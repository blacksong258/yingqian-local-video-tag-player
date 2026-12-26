'use strict';
/**
 * build-desktop.js — 重新组装 / 更新「独立桌面版」绿色目录
 *
 * 依赖 npm i -D electron（国内镜像：ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/）
 * 用法：node scripts/build-desktop.js
 *
 * 输出 dist-desktop/影签/，结构与 zip 交付包一致：
 *   影签.exe + Chromium 运行时 + resources/app/（源码） + bin/
 *
 * ★ 绝不把开发机的 data/ 复制进发行目录。存档由程序运行时自己在 exe 旁边创建
 *   （默认 影签存档/，或 data-location.json 指定的位置）。
 *   覆盖式更新只替换程序文件，用户存档、位置文件一律保留，所以升级不会丢标签和刮削信息。
 *
 * ★ 打包 zip 时只打包「程序文件」，不要打包 影签存档/、data/、backups/、
 *   electron-userdata/ 和 data-location.json —— 那些是用户数据，不是程序的一部分。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const RUNTIME = path.join(ROOT, 'node_modules', 'electron', 'dist');
const OUT = path.join(ROOT, 'dist-desktop', '影签');
const APP = path.join(OUT, 'resources', 'app');

if (!fs.existsSync(path.join(RUNTIME, 'electron.exe'))) {
  console.error('找不到 Electron 运行时，请先执行：npm i -D electron');
  process.exit(1);
}
fs.mkdirSync(APP, { recursive: true });

/**
 * 自己实现递归复制：fs.cpSync 在部分环境下遇到已存在的目标文件会静默跳过，
 * 导致改完代码重新构建后，EXE 里跑的还是旧页面。这里逐文件强制覆盖。
 * skipSame=true 时，若目标文件已存在且大小一致则跳过（用于几百 MB 的运行时，省时间）。
 */
function copyTree(src, dst, skipSame) {
  fs.mkdirSync(dst, { recursive: true });
  let files = 0;
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (ent.isDirectory()) { files += copyTree(s, d, skipSame); continue; }
    if (!ent.isFile()) continue;
    if (skipSame) {
      try {
        const a = fs.statSync(s), b = fs.statSync(d);
        if (b.size === a.size && b.mtimeMs >= a.mtimeMs) continue;
      } catch (_) {}
    }
    fs.copyFileSync(s, d);
    files += 1;
  }
  return files;
}

// 1) Chromium 运行时（体积大，只覆盖确实变化的文件）
const runtimeFiles = copyTree(RUNTIME, OUT, true);
fs.copyFileSync(path.join(RUNTIME, 'electron.exe'), path.join(OUT, '影签.exe'));
try { fs.unlinkSync(path.join(OUT, 'electron.exe')); } catch (_) {}
try { fs.unlinkSync(path.join(OUT, 'resources', 'default_app.asar')); } catch (_) {}

// 2) 应用本体：逐文件强制覆盖，保证一定是最新代码
for (const f of ['package.json', 'main.js', 'icon.ico', 'preload.js', 'mpv-host.js', 'cf-login.js']) {
  const src = path.join(ROOT, 'electron', f);
  if (fs.existsSync(src)) fs.copyFileSync(src, path.join(APP, f));
}
const appFiles = copyTree(path.join(ROOT, 'app'), path.join(APP, 'app'), false);

// 2b) mpv 播放器内核（绿色版单文件 exe，放在 exe 同级的 mpv/ 目录）
const mpvSrc = path.join(ROOT, 'bin', 'mpv', 'mpv.exe');
if (fs.existsSync(mpvSrc)) {
  const mpvDst = path.join(OUT, 'mpv');
  fs.mkdirSync(mpvDst, { recursive: true });
  fs.copyFileSync(mpvSrc, path.join(mpvDst, 'mpv.exe'));
  console.log('已包含 mpv 内核：mpv/mpv.exe');
}

// 3) 转码工具
fs.mkdirSync(path.join(OUT, 'bin'), { recursive: true });
for (const f of ['ffmpeg.exe', 'ffprobe.exe']) {
  fs.copyFileSync(path.join(ROOT, 'bin', f), path.join(OUT, 'bin', f));
}

// 4) 存档一律不碰：不复制开发机 data/，不覆盖用户的位置文件
//    老版本把数据放在 data/，这里只做一次「改名」迁移，内容一个字节都不动。
const legacyData = path.join(OUT, 'data');
const defaultArchive = path.join(OUT, '影签存档');
if (fs.existsSync(legacyData) && !fs.existsSync(defaultArchive)) {
  try {
    fs.renameSync(legacyData, defaultArchive);
    const ptrFile = path.join(OUT, 'data-location.json');
    if (fs.existsSync(ptrFile)) {
      try {
        const ptr = JSON.parse(fs.readFileSync(ptrFile, 'utf8'));
        if (ptr.dataDir && path.resolve(ptr.dataDir).toLowerCase() === legacyData.toLowerCase()) {
          ptr.dataDir = defaultArchive;
          fs.writeFileSync(ptrFile, JSON.stringify(ptr, null, 2) + '\n', 'utf8');
        }
      } catch (_) {}
    }
    console.log(`已将旧存档目录 data/ 原样改名为 影签存档/（内容未改动）`);
  } catch (e) {
    console.log(`旧存档目录改名失败（不影响运行）：${e.message}`);
  }
}
const readme = path.join(ROOT, 'electron', '使用说明.txt');
if (fs.existsSync(readme)) fs.copyFileSync(readme, path.join(OUT, '使用说明.txt'));

const kept = ['影签存档', 'data', 'data-location.json'].filter((n) => fs.existsSync(path.join(OUT, n)));
console.log(`独立桌面版已更新：${OUT}（运行时更新 ${runtimeFiles} 个文件，应用代码 ${appFiles} 个文件）`);
console.log(`存档保持不动：${kept.length ? kept.join('、') : '首次运行会自行创建 影签存档/'}`);
console.log('提示：打包 zip 时请排除 影签存档/、data/、backups/、electron-userdata/ 与 data-location.json');
