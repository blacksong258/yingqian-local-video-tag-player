'use strict';
/**
 * thumbs.js — 缩略图管线
 * 优先级：刮削海报（由前端决定）> Windows 系统原生缩略图 > ffmpeg 抽帧 > 占位图
 * 系统缩略图通过一次 PowerShell 进程批量提取，避免每个文件起一个进程。
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { spawn } = require('child_process');
const { DIRS } = require('./store');
const { IS_PKG } = require('./paths');
const media = require('./media');

const PS_SRC = path.join(__dirname, '..', 'tools', 'shellthumb.ps1');
let psScript = null;
/**
 * PowerShell 读不了打包进 exe 的虚拟文件，所以 pkg 模式下先把脚本释放到 data/tmp。
 */
function ensurePsScript() {
  if (psScript) return psScript;
  if (!IS_PKG) { psScript = PS_SRC; return psScript; }
  try {
    fs.mkdirSync(DIRS.tmp, { recursive: true });
    const dst = path.join(DIRS.tmp, 'shellthumb.ps1');
    if (!fs.existsSync(dst)) fs.writeFileSync(dst, fs.readFileSync(PS_SRC));
    psScript = dst;
  } catch (e) { psScript = PS_SRC; }
  return psScript;
}
const queue = [];
const inflight = new Map();
const failed = new Set();
let timer = null;
let batchNo = 0;

function outPath(video, size) {
  return path.join(DIRS.thumbs, `${video.id}_${size}.png`);
}

function runShellBatch(tasks) {
  return new Promise((resolve) => {
    if (!tasks.length) return resolve([]);
    batchNo += 1;
    const taskFile = path.join(DIRS.tmp, `thumb-${Date.now()}-${batchNo}.json`);
    fs.writeFile(taskFile, JSON.stringify(tasks), 'utf8', (err) => {
      if (err) return resolve([]);
      const child = spawn('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass',
        '-File', ensurePsScript(), '-TaskFile', taskFile,
      ], { windowsHide: true });
      let out = '';
      let errOut = '';
      child.stdout.on('data', (d) => { out += d.toString(); });
      child.stderr.on('data', (d) => { errOut += d.toString(); });
      const killer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} }, 45000);
      child.on('error', () => { clearTimeout(killer); resolve([]); });
      child.on('close', () => {
        clearTimeout(killer);
        if (errOut && !out) console.warn('[thumbs] shell error', errOut.slice(0, 200));
        fsp.unlink(taskFile).catch(() => {});
        const rows = [];
        for (const line of out.split(/\r?\n/)) {
          const parts = line.split('\t');
          if (parts[0] === 'OK') {
            rows.push({ ok: true, dst: parts[1], w: Number(parts[2]) || 0, h: Number(parts[3]) || 0, alpha: Number(parts[4]) });
          }
        }
        resolve(rows);
      });
    });
  });
}

function flush() {
  timer = null;
  if (!queue.length) return;
  const batch = queue.splice(0, 24);
  runShellBatch(batch.map((t) => ({ src: t.src, dst: t.dst, size: t.size })))
    .then(async (rows) => {
      const good = new Map();
      for (const r of rows) {
        // 正方形 / 四角透明 => 拿到的是文件类型图标而不是真实画面，交给 ffmpeg 抽帧
        const isIcon = r.alpha === 0 || (r.w > 0 && r.w === r.h);
        if (r.ok && !isIcon) good.set(r.dst, true);
      }
      for (const t of batch) {
        if (good.get(t.dst) && fs.existsSync(t.dst)) {
          t.resolve(t.dst);
          continue;
        }
        try { if (fs.existsSync(t.dst)) await fsp.unlink(t.dst); } catch (_) {}
        const ok = await fallbackFrame(t.src, t.dst);
        if (ok) t.resolve(t.dst);
        else { failed.add(t.videoId); t.resolve(null); }
      }
      if (queue.length) schedule();
    })
    .catch(() => {
      for (const t of batch) t.resolve(null);
      if (queue.length) schedule();
    });
}

function schedule() {
  if (timer) return;
  timer = setTimeout(flush, 220);
}

async function fallbackFrame(src, dst) {
  const probes = [5, 1, 0];
  for (const at of probes) {
    const ok = await media.grabFrame(src, dst, at);
    if (ok) return true;
  }
  return false;
}

/** 获取（并生成）缩略图文件路径，失败返回 null */
function ensureThumb(video, size = 480) {
  const dst = outPath(video, size);
  if (fs.existsSync(dst)) return Promise.resolve(dst);
  if (failed.has(video.id)) return Promise.resolve(null);
  if (inflight.has(dst)) return inflight.get(dst);
  const p = new Promise((resolve) => {
    queue.push({ src: video.path, dst, size, videoId: video.id, resolve });
    schedule();
  });
  inflight.set(dst, p);
  p.finally(() => inflight.delete(dst));
  return p;
}

function invalidate(videoId) {
  failed.delete(videoId);
  try {
    for (const f of fs.readdirSync(DIRS.thumbs)) {
      if (f.startsWith(videoId + '_')) fs.unlinkSync(path.join(DIRS.thumbs, f));
    }
  } catch (_) {}
}

module.exports = { ensureThumb, invalidate, outPath };
