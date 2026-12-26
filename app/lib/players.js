'use strict';
/**
 * players.js — 外部播放器探测与调用
 *  只做两件事：列出本机可用的播放器、用指定播放器打开某个视频文件。
 *  不联网、不下载，全部是本地进程调用。
 *
 * 探测顺序：常见安装路径 → 注册表（App Paths / 厂商安装键 / 卸载项里的 InstallLocation）
 * 绿色版（解压在 D:\下载\PotPlayer… 这种）只能靠「选择程序」手动指定，但路径会被完整记住。
 */
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');

/** 常见播放器的默认安装位置（找不到也没关系，支持在设置里手动添加） */
const KNOWN = [
  {
    id: 'potplayer', name: 'PotPlayer',
    paths: [
      'C:/Program Files/DAUM/PotPlayer/PotPlayerMini64.exe',
      'C:/Program Files/DAUM/PotPlayer/PotPlayer64.exe',
      'C:/Program Files/DAUM/PotPlayer/PotPlayerMini.exe',
      'C:/Program Files (x86)/DAUM/PotPlayer/PotPlayerMini64.exe',
      'C:/Program Files (x86)/DAUM/PotPlayer/PotPlayerMini.exe',
      'C:/Program Files/PotPlayer/PotPlayerMini64.exe',
      'C:/Program Files/PotPlayer/PotPlayer64.exe',
      'C:/Program Files/PotPlayer/PotPlayerMini.exe',
      'D:/Program Files/DAUM/PotPlayer/PotPlayerMini64.exe',
      'D:/Program Files/PotPlayer/PotPlayerMini64.exe',
      'D:/PotPlayer/PotPlayerMini64.exe',
    ],
    exeNames: ['potplayermini64.exe', 'potplayer64.exe', 'potplayermini.exe', 'potplayer.exe'],
  },
  {
    id: 'vlc', name: 'VLC',
    paths: [
      'C:/Program Files/VideoLAN/VLC/vlc.exe',
      'C:/Program Files (x86)/VideoLAN/VLC/vlc.exe',
    ],
    exeNames: ['vlc.exe'],
  },
  {
    id: 'mpc-hc', name: 'MPC-HC',
    paths: [
      'C:/Program Files/MPC-HC/mpc-hc64.exe',
      'C:/Program Files (x86)/MPC-HC/mpc-hc.exe',
      'C:/Program Files (x86)/K-Lite Codec Pack/MPC-HC64/mpc-hc64.exe',
      'C:/Program Files/K-Lite Codec Pack/MPC-HC64/mpc-hc64.exe',
    ],
    exeNames: ['mpc-hc64.exe', 'mpc-hc.exe'],
  },
  {
    id: 'mpc-be', name: 'MPC-BE',
    paths: [
      'C:/Program Files/MPC-BE x64/mpc-be64.exe',
      'C:/Program Files/MPC-BE/mpc-be.exe',
      'C:/Program Files (x86)/MPC-BE/mpc-be.exe',
    ],
    exeNames: ['mpc-be64.exe', 'mpc-be.exe'],
  },
  {
    id: 'mpv', name: 'mpv',
    paths: [
      'C:/Program Files/mpv/mpv.exe',
      'C:/Program Files (x86)/mpv/mpv.exe',
    ],
    exeNames: ['mpv.exe'],
  },
  {
    id: 'kmplayer', name: 'KMPlayer',
    paths: [
      'C:/Program Files (x86)/KMPlayer/KMPlayer.exe',
      'C:/Program Files/KMPlayer/KMPlayer.exe',
    ],
    exeNames: ['kmplayer.exe'],
  },
  {
    id: 'qqplayer', name: 'QQ 影音',
    paths: [
      'C:/Program Files (x86)/Tencent/QQPlayer/QQPlayer.exe',
      'C:/Program Files/Tencent/QQPlayer/QQPlayer.exe',
    ],
    exeNames: ['qqplayer.exe'],
  },
  {
    id: 'thunder', name: '迅雷影音',
    paths: [
      'C:/Program Files (x86)/Thunder Network/XMP/XMP.exe',
      'C:/Program Files/Thunder Network/XMP/XMP.exe',
    ],
    exeNames: ['xmp.exe'],
  },
  {
    id: 'storm', name: '暴风影音',
    paths: [
      'C:/Program Files/Baofeng/StormPlayer/StormPlayer.exe',
      'C:/Program Files (x86)/Baofeng/StormPlayer/StormPlayer.exe',
    ],
    exeNames: ['stormplayer.exe'],
  },
  {
    id: 'wmp', name: 'Windows Media Player',
    paths: [
      'C:/Program Files/Windows Media Player/wmplayer.exe',
      'C:/Program Files (x86)/Windows Media Player/wmplayer.exe',
    ],
    exeNames: ['wmplayer.exe'],
  },
];

let cache = { at: 0, list: [] };
let regScanned = false;
let regPending = null;

function exists(p) {
  try { return !!p && fs.existsSync(p) && fs.statSync(p).isFile(); } catch (_) { return false; }
}

function normPath(p) {
  let s = String(p || '').trim();
  s = s.replace(/^"+|"+$/g, '').replace(/^'+|'+$/g, '').trim();
  if (/^%([A-Za-z_]+)%/.test(s) || /^~/.test(s)) {
    s = s.replace(/%([A-Za-z_]+)%/g, (m, k) => process.env[k] || m);
    if (s.startsWith('~')) s = s.replace('~', process.env.USERPROFILE || '');
  }
  const unc = /^\\\\|^\/\//.test(s);
  s = s.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  if (unc) s = '/' + s;
  return s;
}

/** 注册表扫描：App Paths + 厂商安装键 + 卸载项 InstallLocation，返回可执行文件/安装目录 */
function registryLookup() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve([]);
    const script = `
$out = New-Object System.Collections.Generic.List[string]
foreach($r in @('HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths','HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths','HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths')){
  if(Test-Path $r){ Get-ChildItem $r -ErrorAction SilentlyContinue | ForEach-Object {
    $v = (Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue).'(default)'
    if($v){ $out.Add([string]$v) }
  } }
}
foreach($k in @('HKLM:\\SOFTWARE\\DAUM\\PotPlayer','HKLM:\\SOFTWARE\\WOW6432Node\\DAUM\\PotPlayer','HKCU:\\SOFTWARE\\DAUM\\PotPlayer','HKLM:\\SOFTWARE\\VideoLAN\\VLC','HKLM:\\SOFTWARE\\WOW6432Node\\VideoLAN\\VLC')){
  if(Test-Path $k){
    $p = Get-ItemProperty $k -ErrorAction SilentlyContinue
    foreach($n in @('ProgramPath','InstallPath','InstallDir','ProgramDir','Path')){ if($p.$n){ $out.Add([string]$p.$n) } }
  }
}
foreach($r in @('HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall','HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall','HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall')){
  if(Test-Path $r){ Get-ChildItem $r -ErrorAction SilentlyContinue | ForEach-Object {
    $p = Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue
    if($p.DisplayName -and $p.InstallLocation -and ($p.DisplayName -match 'PotPlayer|VLC media|MPC-HC|MPC-BE|mpv|KMPlayer')){
      $out.Add([string]$p.InstallLocation)
    }
  } }
}
# 文件关联里登记的打开命令，绿色版也常常会写这一条
foreach($k in @('HKCR:\\Applications\\PotPlayerMini64.exe\\shell\\open\\command','HKCR:\\Applications\\PotPlayer64.exe\\shell\\open\\command')){
  if(Test-Path $k){ $v = (Get-ItemProperty $k -ErrorAction SilentlyContinue).'(default)'; if($v){ $out.Add([string]$v) } }
}
$out | Select-Object -Unique | ConvertTo-Json -Compress
`;
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { windowsHide: true });
    let out = '';
    const timer = setTimeout(() => { try { child.kill(); } catch (_) {} resolve([]); }, 12000);
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.on('error', () => { clearTimeout(timer); resolve([]); });
    child.on('close', () => {
      clearTimeout(timer);
      try {
        const raw = out.trim();
        if (!raw) return resolve([]);
        const arr = JSON.parse(raw);
        resolve((Array.isArray(arr) ? arr : [arr]).map((s) => String(s || '')).filter(Boolean));
      } catch (e) { resolve([]); }
    });
  });
}

/** 把注册表线索变成「某个播放器的实际 exe」 */
function resolveFromHints(hints) {
  const found = new Map();
  for (const raw of hints) {
    let p = normPath(raw);
    // 命令串可能是 "C:\...\PotPlayerMini64.exe" "%1"
    const m = /^"?([^"]+\.exe)"?/i.exec(p);
    if (m) p = m[1];
    if (!p) continue;
    const base = path.basename(p).toLowerCase();
    let hitExe = '';
    if (/\.exe$/i.test(base) && exists(p)) hitExe = p;
    if (!hitExe) {
      // 传过来的是安装目录：在里面找已知的 exe
      const dir = p.replace(/\/+$/, '');
      let names = [];
      try { names = fs.readdirSync(dir); } catch (e) { continue; }
      const lower = names.map((n) => n.toLowerCase());
      for (const def of KNOWN) {
        if (found.has(def.id)) continue;
        const idx = lower.findIndex((n) => def.exeNames.includes(n));
        if (idx >= 0) { hitExe = path.join(dir, names[idx]).replace(/\\/g, '/'); break; }
      }
    }
    if (!hitExe) continue;
    const exeBase = path.basename(hitExe).toLowerCase();
    const def = KNOWN.find((d) => d.exeNames.includes(exeBase));
    if (def && !found.has(def.id)) found.set(def.id, hitExe);
    else if (/^potplayer/i.test(exeBase) && !found.has('potplayer')) found.set('potplayer', hitExe);
  }
  return found;
}

/** 快速路径：只按常见安装位置判断，不调用任何外部进程 */
function scanPaths() {
  const found = [];
  for (const def of KNOWN) {
    const hit = def.paths.map(normPath).find(exists);
    if (hit) found.push({ id: def.id, name: def.name, path: hit, builtin: true });
  }
  return found;
}

/** 后台补扫注册表（只在启动后跑一次，不阻塞页面） */
function warmRegistry() {
  if (regScanned) return regPending || Promise.resolve(cache.list);
  regScanned = true;
  const base = cache.list.length ? cache.list : scanPaths();
  regPending = registryLookup().then((hints) => {
    const next = base.slice();
    const found = resolveFromHints(hints);
    for (const def of KNOWN) {
      if (next.some((f) => f.id === def.id)) continue;
      const p = found.get(def.id);
      if (p && exists(p)) next.push({ id: def.id, name: def.name, path: p, builtin: true });
    }
    cache = { at: Date.now(), list: next };
    return next;
  }).catch(() => cache.list);
  return regPending;
}

/** 列出可用播放器：系统默认 + 已安装 + 自定义 */
function list(store) {
  if (!cache.list.length) cache = { at: Date.now(), list: scanPaths() };
  warmRegistry();
  return withCustom(cache.list, store);
}

function withCustom(base, store) {
  const seen = new Set(base.map((b) => String(b.path || '').toLowerCase()).filter(Boolean));
  const custom = ((store && store.config && store.config.players) || [])
    .filter((p) => exists(p.path) && !seen.has(String(p.path).toLowerCase()));
  const out = [{ id: 'system', name: '系统默认程序', path: '', builtin: true, system: true }, ...base, ...custom.map((p) => ({ ...p, builtin: false }))];
  return out;
}

function invalidate() { cache = { at: 0, list: [] }; regScanned = false; regPending = null; }

/** 解析某个播放器 id 实际对应的 exe（自定义 > 已探测 > 常见路径 > 注册表线索） */
function resolve(playerId, store) {
  const id = String(playerId || '');
  const custom = ((store && store.config && store.config.players) || []).find((p) => p.id === id);
  if (custom) return { id, name: custom.name, path: normPath(custom.path), custom: true };
  const detected = (cache.list || []).find((f) => f.id === id);
  if (detected && detected.path) return { id, name: detected.name, path: detected.path };
  const def = KNOWN.find((k) => k.id === id);
  if (def) {
    const hit = def.paths.map(normPath).find(exists);
    if (hit) return { id, name: def.name, path: hit };
    const all = list(store).find((f) => f.id === id);
    if (all && all.path) return { id, name: all.name, path: all.path };
    return { id, name: def.name, path: '' };
  }
  return null;
}

/** 打开一个文件：playerId === 'system' 走系统默认关联 */
function open(playerId, filePath, store) {
  if (!exists(filePath)) throw new Error('文件不存在或已被移动');
  if (!playerId || playerId === 'system') {
    if (process.platform === 'win32') {
      // Start-Process 走系统文件关联，不需要知道具体播放器
      const ps = `Start-Process -LiteralPath ${JSON.stringify(filePath)}`;
      spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps], {
        windowsHide: true, detached: true, stdio: 'ignore',
      }).unref();
    } else if (process.platform === 'darwin') {
      execFile('open', [filePath], () => {});
    } else {
      execFile('xdg-open', [filePath], () => {});
    }
    return { ok: true, player: '系统默认程序' };
  }
  const target = resolve(playerId, store);
  if (!target) throw new Error('找不到这个播放器，请在设置里重新添加');
  if (!target.path) throw new Error(`没有找到「${target.name}」的程序路径，请在设置里点「选择程序…」重新指定`);
  if (!exists(target.path)) throw new Error(`「${target.name}」的程序已不在 ${target.path}，可能被移动或卸载了`);
  const child = spawn(target.path, [filePath], { detached: true, stdio: 'ignore', windowsHide: false });
  child.unref();
  return { ok: true, player: target.name };
}

module.exports = { list, open, resolve, invalidate, KNOWN, exists, normPath, warmRegistry };
