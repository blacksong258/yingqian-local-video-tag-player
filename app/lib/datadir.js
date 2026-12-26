'use strict';
/**
 * datadir.js — 「存档」放在哪里
 *
 * 核心原则：程序和存档分开。程序文件随便换、随便覆盖，存档永远不动。
 *
 *   1) 默认：<exe 所在目录>/影签存档/          —— 和 exe 在同一个文件夹，绿色便携
 *   2) 自选：exe 旁边的 data-location.json 里写绝对路径（设置页可改，也能手动编辑）
 *   3) 环境变量 YQ_DATA_DIR 优先级最高，给测试和高级用户用
 *   4) 老版本数据 <exe 目录>/data/ 会自动认领，绝不丢
 *
 * 这个模块只依赖 paths.js，不依赖 store.js（避免循环引用）。
 * 所有写盘（配置、封面、缩略图、头像、日志、浏览器缓存）都收拢到这个目录，
 * 不会往 C:\Users\...\AppData、Program Files、系统临时目录里丢东西。
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { ROOT } = require('./paths');

const POINTER_NAME = 'data-location.json';   // 放在 exe 旁边，升级时不要删
const SELF_MARK_NAME = '存档位置.json';       // 放在存档目录自己里面，方便整包搬走后被发现
const DEFAULT_DIRNAME = '影签存档';
const LEGACY_DIRNAME = 'data';

/** 存档里的核心 JSON：刮削信息、标签、统计、发射记录、女优头像档案全在这里 */
const DATA_FILES = [
  'config.json', 'library.json', 'tags.json', 'stats.json',
  'meta.json', 'launches.json', 'actresses.json',
];
/** 存档里的图片资源（cache 是可再生的转码缓存、tmp 是临时文件，都不迁移） */
const ASSET_DIRS = ['thumbs', 'posters', 'avatars'];
/** 可再生 / 浏览器缓存类目录：不参与体积统计，也不跟着搬家 */
const SKIP_COPY = new Set([
  'cache', 'tmp', 'backups', 'edge-profile', 'electron-userdata',
  'crashdumps', 'logs', 'session',
]);

function norm(p) {
  return path.resolve(String(p || '').trim().replace(/^"|"$/g, ''));
}

function safeJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; }
}

function hasData(dir) {
  return fs.existsSync(path.join(dir, 'config.json'))
    || fs.existsSync(path.join(dir, 'library.json'));
}

/** 判断某个位置是不是 Windows 的系统/受保护区域，那里不该被程序写数据 */
function systemRisk(dir) {
  const p = norm(dir).toLowerCase().replace(/\//g, '\\');
  const sys = (process.env.windir || process.env.SystemRoot || 'C:\\Windows').toLowerCase();
  const pf = (process.env.ProgramFiles || 'C:\\Program Files').toLowerCase();
  const pf86 = (process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)').toLowerCase();
  const appdata = (process.env.APPDATA || '').toLowerCase();
  const localappdata = (process.env.LOCALAPPDATA || '').toLowerCase();
  const temp = os.tmpdir().toLowerCase();
  const home = os.homedir().toLowerCase();
  const checks = [
    [sys, 'Windows 系统目录'],
    [pf, 'Program Files'],
    [pf86, 'Program Files (x86)'],
    [appdata, 'AppData'],
    [localappdata, 'LocalAppData'],
    [temp, '系统临时目录'],
    [path.join(home, 'appdata'), '用户 AppData'],
  ];
  for (const [base, label] of checks) {
    if (base && (p === base || p.startsWith(base + '\\'))) return label;
  }
  return '';
}

/** 真正试写一次，避免 exe 被放进只读目录后整个程序起不来 */
function probeWritable(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    // 固定文件名，反复探测不会越积越多；删不掉（被杀软占用等）也不影响「可写」的结论
    const t = path.join(dir, '.write-test');
    fs.writeFileSync(t, 'ok', 'utf8');
    try { fs.unlinkSync(t); } catch (_) {}
    return true;
  } catch (_) {
    return false;
  }
}

/** 默认目录不可写时，优先找非系统盘，实在不行才退回用户文档目录 */
function findWritableFallback() {
  const tried = [];
  if (process.platform === 'win32') {
    for (let c = 68; c <= 90; c += 1) {           // D: ~ Z:
      const drive = String.fromCharCode(c) + ':\\';
      try { if (!fs.existsSync(drive)) continue; } catch (_) { continue; }
      const dir = path.join(drive, DEFAULT_DIRNAME);
      tried.push(dir);
      if (probeWritable(dir)) return dir;
    }
  }
  const docs = path.join(os.homedir(), 'Documents', DEFAULT_DIRNAME);
  tried.push(docs);
  if (probeWritable(docs)) return docs;
  const tmp = path.join(os.tmpdir(), DEFAULT_DIRNAME);
  tried.push(tmp);
  if (probeWritable(tmp)) return tmp;
  return null;
}

function pointerCandidates() {
  return [
    path.join(ROOT, POINTER_NAME),
    path.join(ROOT, DEFAULT_DIRNAME, SELF_MARK_NAME),
    path.join(ROOT, LEGACY_DIRNAME, SELF_MARK_NAME),
  ];
}

/** 指针支持 {"dataDir":"D:\\..."} 和「一行纯路径」两种写法 */
function readPointer() {
  for (const file of pointerCandidates()) {
    let raw = '';
    try { raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim(); } catch (_) { continue; }
    if (!raw) continue;
    let dir = '';
    const obj = safeJson(file);
    if (obj && typeof obj === 'object') dir = obj.dataDir || obj.dir || obj.path || '';
    else if (!/^\s*\{/.test(raw)) dir = raw.split(/\r?\n/)[0].trim();
    if (!dir) continue;
    return { dir: norm(dir), from: file };
  }
  return null;
}

const state = {
  dir: '',
  defaultDir: path.join(ROOT, DEFAULT_DIRNAME),
  source: '',
  pointerPath: path.join(ROOT, POINTER_NAME),
  pointerWritable: true,
  warning: '',
};

function resolve() {
  const legacyDir = path.join(ROOT, LEGACY_DIRNAME);
  let dir = path.join(ROOT, DEFAULT_DIRNAME);
  let source = 'default';

  const env = String(process.env.YQ_DATA_DIR || '').trim();
  if (env) {
    dir = norm(env);
    source = 'env';
  } else {
    const ptr = readPointer();
    if (ptr) {
      dir = ptr.dir;
      source = 'pointer';
    } else if (hasData(legacyDir) && !hasData(dir)) {
      // 老版本 / 旧开发版的数据放在 data/，直接认领，不让用户重新刮削
      dir = legacyDir;
      source = 'legacy';
    }
  }

  const risk = systemRisk(dir);
  if (risk) {
    // 程序被装进 Program Files / AppData 时，绝不往那里写，自动挪到可写的盘
    const fb = findWritableFallback();
    if (fb) {
      dir = fb;
      source = 'fallback';
      state.warning = `程序位于${risk}，存档已自动改放到 ${fb}`;
    } else {
      state.warning = `存档位置在${risk}，可能没有写入权限`;
    }
  }

  if (!probeWritable(dir)) {
    const fb = findWritableFallback();
    if (fb) {
      dir = fb;
      source = 'fallback';
      state.warning = `默认存档目录不可写，已自动改放到 ${fb}`;
    } else {
      state.warning = '存档目录不可写，数据可能无法保存！';
    }
  }

  state.dir = dir;
  state.source = source;
  if (source !== 'fallback') applySource(dir);   // 指针指向默认目录时，仍标成「默认」而不是「自定义」
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
  // 指针文件能写就写一份；写不了也不影响本次运行（设置页会提示）
  state.pointerWritable = probeWritable(ROOT);
  return state;
}

resolve();

/** 切换位置后重新判断来源，设置页的「默认 / 自定义」标签才不会一直显示旧值 */
function sourceFor(dir) {
  if (String(process.env.YQ_DATA_DIR || '').trim()) return 'env';
  const p = norm(dir).toLowerCase();
  if (p === path.join(ROOT, LEGACY_DIRNAME).toLowerCase()) return 'legacy';
  if (p === norm(state.defaultDir).toLowerCase()) return 'default';
  return 'pointer';
}

function applySource(dir) { state.source = sourceFor(dir); return state.source; }

function current() { return state.dir; }
function defaultDir() { return state.defaultDir; }
function source() { return state.source; }
function warning() { return state.warning; }
function isDefault() {
  return norm(state.dir).toLowerCase() === norm(state.defaultDir).toLowerCase()
    || norm(state.dir).toLowerCase() === path.join(ROOT, LEGACY_DIRNAME).toLowerCase();
}

/** 把位置记到 exe 旁边；同时在存档目录里留一份自描述，方便整包搬走后找回 */
function persist(dir) {
  const target = norm(dir);
  state.dir = target;
  applySource(target);
  const body = JSON.stringify({
    app: '影签',
    dataDir: target,
    note: '这是影签的存档位置。升级时保留本文件，或在新版设置里重新指定同一目录即可。',
  }, null, 2) + '\n';
  let ok = false;
  try { fs.writeFileSync(path.join(ROOT, POINTER_NAME), body, 'utf8'); ok = true; } catch (_) {}
  try { fs.writeFileSync(path.join(target, SELF_MARK_NAME), body, 'utf8'); } catch (_) {}
  state.pointerWritable = ok;
  return ok;
}

function setCurrent(dir) {
  state.dir = norm(dir);
  applySource(state.dir);
  return state.dir;
}

/** 递归复制一个目录（只用于存档内部的图片资源） */
function copyDir(src, dst, stats) {
  let entries = [];
  try { entries = fs.readdirSync(src, { withFileTypes: true }); } catch (_) { return; }
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of entries) {
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (ent.isDirectory()) { copyDir(s, d, stats); continue; }
    if (!ent.isFile()) continue;
    try {
      fs.copyFileSync(s, d);
      stats.files += 1;
      stats.bytes += fs.statSync(s).size;
    } catch (_) {}
  }
}

/**
 * 把存档从 from 复制到 to。
 * 目标里已经有 config.json 时视为「接管一份已有存档」：不覆盖，只返回 adopted。
 */
function copyArchive(from, to, opts) {
  const o = opts || {};
  const stats = { files: 0, bytes: 0, adopted: false };
  const src = norm(from), dst = norm(to);
  if (src.toLowerCase() === dst.toLowerCase()) return { ...stats, same: true };
  if (hasData(dst) && !o.overwrite) return { ...stats, adopted: true };
  fs.mkdirSync(dst, { recursive: true });
  for (const name of DATA_FILES) {
    const s = path.join(src, name);
    if (!fs.existsSync(s)) continue;
    fs.copyFileSync(s, path.join(dst, name));
    stats.files += 1;
    stats.bytes += fs.statSync(s).size;
  }
  if (o.full !== false) {
    for (const name of ASSET_DIRS) copyDir(path.join(src, name), path.join(dst, name), stats);
    // 备份也是存档的一部分，搬家时一起带走（体积统计里不算它，避免数字虚高）
    copyDir(path.join(src, 'backups'), path.join(dst, 'backups'), stats);
  }
  // 顺手把日志之外的说明文件也带过去，方便用户辨认这不是空文件夹
  try {
    fs.writeFileSync(path.join(dst, '存档说明.txt'),
      '影签存档目录\r\n\r\n这里保存：标签、刮削元数据、封面、缩略图、女优头像、发射记录。\r\n'
      + '升级程序时请不要删除本文件夹；想搬家请在「设置 → 存档」里改位置，或直接复制整个文件夹。\r\n'
      + 'backups 子目录是自动/手动备份，用于误删或更新后回滚。\r\n', 'utf8');
  } catch (_) {}
  return stats;
}

/** 统计存档里到底有多少东西（给设置页展示） */
function counts(dir) {
  const root = norm(dir);
  const read = (name) => safeJson(path.join(root, name)) || {};
  const lib = read('library.json');
  const tags = read('tags.json');
  const meta = read('meta.json');
  const stats = read('stats.json');
  const launches = read('launches.json');
  const actresses = read('actresses.json');
  const countFiles = (sub) => {
    try { return fs.readdirSync(path.join(root, sub)).filter((f) => !f.startsWith('.')).length; }
    catch (_) { return 0; }
  };
  return {
    videos: Object.keys(lib.videos || {}).length,
    tags: (tags.tags || []).length,
    taggedVideos: Object.keys(tags.assignments || {}).length,
    meta: Object.keys(meta.items || {}).length,
    played: Object.keys(stats.items || {}).length,
    launches: (launches.items || []).length,
    actresses: Object.keys(actresses.items || {}).length,
    posters: countFiles('posters'),
    thumbs: countFiles('thumbs'),
    avatars: countFiles('avatars'),
  };
}

function dirSize(dir) {
  let total = 0;
  const walk = (d, depth) => {
    if (depth > 3) return;
    let list = [];
    try { list = fs.readdirSync(d, { withFileTypes: true }); } catch (_) { return; }
    for (const e of list) {
      if (SKIP_COPY.has(e.name.toLowerCase())) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.isFile()) { try { total += fs.statSync(p).size; } catch (_) {} }
    }
  };
  walk(norm(dir), 0);
  return total;
}

/**
 * 升级后把新版解压到了新文件夹？扫描附近可能存在的旧存档，让用户可以一键接管。
 * 只读、不深挖、不碰系统目录，最多返回 12 条。
 */
function discover() {
  const out = [];
  const seen = new Set();
  const push = (dir) => {
    const p = norm(dir);
    if (seen.has(p.toLowerCase())) return;
    seen.add(p.toLowerCase());
    // 必须同时有 config.json + library.json，避免把别的软件的 config.json 认成存档
    if (!fs.existsSync(path.join(p, 'config.json')) || !fs.existsSync(path.join(p, 'library.json'))) return;
    if (systemRisk(p)) return;
    const c = counts(p);
    out.push({ path: p, ...c, bytes: dirSize(p), isCurrent: p.toLowerCase() === norm(state.dir).toLowerCase() });
  };
  const parent = path.dirname(ROOT);
  try {
    for (const ent of fs.readdirSync(parent, { withFileTypes: true })) {
      if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
      const base = path.join(parent, ent.name);
      if (norm(base).toLowerCase() === norm(ROOT).toLowerCase()) continue;
      push(base);
      push(path.join(base, DEFAULT_DIRNAME));
      push(path.join(base, LEGACY_DIRNAME));
      if (out.length >= 12) break;
    }
  } catch (_) {}
  if (process.platform === 'win32' && out.length < 12) {
    for (let c = 67; c <= 90; c += 1) {
      const drive = String.fromCharCode(c) + ':\\';
      try { if (!fs.existsSync(drive)) continue; } catch (_) { continue; }
      push(path.join(drive, DEFAULT_DIRNAME));
      if (out.length >= 12) break;
    }
  }
  push(path.join(ROOT, LEGACY_DIRNAME));
  return out;
}

function info() {
  const dir = state.dir;
  return {
    dir,
    defaultDir: state.defaultDir,
    rootDir: ROOT,
    pointer: state.pointerPath,
    pointerWritable: state.pointerWritable,
    source: state.source,
    isDefault: isDefault(),
    writable: probeWritable(dir),
    risk: systemRisk(dir),
    warning: state.warning,
    drive: path.parse(dir).root,
    bytes: dirSize(dir),
    counts: counts(dir),
  };
}

module.exports = {
  ROOT, DEFAULT_DIRNAME, LEGACY_DIRNAME, POINTER_NAME, SELF_MARK_NAME,
  DATA_FILES, ASSET_DIRS, SKIP_COPY,
  current, defaultDir, source, warning, isDefault, info,
  persist, setCurrent, copyArchive, counts, dirSize, discover,
  systemRisk, probeWritable, norm, hasData, readPointer, pointerCandidates,
};
