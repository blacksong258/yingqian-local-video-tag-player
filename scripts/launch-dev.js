'use strict';
/**
 * 开发版试用启动器（启动影签.bat 的兜底分支调用）。
 *
 * 注意：主入口已经是「双击直接开独立桌面版 EXE」，不需要 Node、不需要浏览器。
 * 这里只在 EXE 不存在时才会被用到。
 *
 * 解决的问题：
 *   1) 系统 PATH 里通常没有 node（WorkBuddy 自带的不在用户 PATH），由 bat 负责探测；
 *   2) 以前双击 bat 时若已有服务占着 7788 会 EADDRINUSE，窗口一闪而过；
 *   3) 以前依赖「默认浏览器关联」弹页面，关联坏了就什么也看不到；
 *      现在优先用 Edge / Chrome 的 --app 独立窗口，profile 也放在存档目录，
 *      不写系统 AppData；实在找不到浏览器才回退到 start 命令。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.PORT || 7788);
const URL = `http://127.0.0.1:${PORT}/`;
const NO_OPEN = process.env.YQ_NO_OPEN === '1';
const LOG = path.join(ROOT, 'data', 'server.log');

function ping() {
  return new Promise((resolve) => {
    const req = http.request(
      { host: '127.0.0.1', port: PORT, path: '/api/app/ping', timeout: 1200 },
      (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => {
          let ok = false;
          try { ok = JSON.parse(body).app === 'yingqian'; } catch (_) {}
          resolve(ok);
        });
      }
    );
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.end();
  });
}

function findBrowser() {
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const pf = process.env.ProgramFiles || 'C:\\Program Files';
  const la = process.env.LOCALAPPDATA || '';
  const cands = [
    path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(la, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(la, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ];
  return cands.find((p) => { try { return fs.existsSync(p); } catch (_) { return false; } }) || null;
}

function fallbackOpen(env) {
  try { execFile('cmd.exe', ['/c', 'start', '', URL], { windowsHide: true, env }, () => {}); } catch (_) {}
}

function openBrowser() {
  if (NO_OPEN) { console.log('  (YQ_NO_OPEN=1，已跳过自动打开窗口)'); return; }
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const exe = findBrowser();
  if (!exe) {
    console.log('  未找到 Edge / Chrome，改用系统默认浏览器打开：' + URL);
    fallbackOpen(env);
    return;
  }
  const profile = path.join(ROOT, 'data', 'edge-profile');
  try { fs.mkdirSync(profile, { recursive: true }); } catch (_) {}
  const child = spawn(exe, [
    `--app=${URL}`,
    `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--window-size=1440,900',
  ], { detached: true, stdio: 'ignore', env });
  child.on('error', () => fallbackOpen(env));
  child.unref();
  console.log('  已打开独立窗口（浏览器配置放在存档目录，不写 C 盘）');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  console.log('');
  console.log('  影签 · 本地试用（服务模式）');
  console.log('  ------------------------------------');

  if (await ping()) {
    console.log('  检测到影签服务已在运行，直接打开页面：');
    console.log('  ' + URL);
    openBrowser();
    await sleep(400);   // 给窗口进程一点启动时间，避免主进程退出太快
    console.log('');
    console.log('  这个窗口可以关闭，服务会继续在后台运行。');
    return;
  }

  console.log('  正在启动本地服务，请稍候…');
  // 服务独立常驻：关掉这个黑窗口也不会把服务带走，下次双击直接开页面。
  try { fs.mkdirSync(path.dirname(LOG), { recursive: true }); } catch (_) {}
  let logFd;
  try { logFd = fs.openSync(LOG, 'a'); } catch (_) { logFd = 'ignore'; }
  const child = spawn(process.execPath, [path.join(ROOT, 'app', 'server.js')], {
    cwd: ROOT,
    stdio: ['ignore', logFd, logFd],
    detached: true,
    windowsHide: true,
    env: { ...process.env, AUTO_OPEN: '0' },
  });
  child.on('error', (e) => { console.error('  服务启动失败：' + e.message); process.exitCode = 1; });
  child.unref();

  for (let i = 0; i < 60; i++) {
    await sleep(300);
    if (await ping()) {
      console.log('  服务已就绪：' + URL);
      openBrowser();
      console.log('  窗口已打开；服务在后台常驻，可以关闭此窗口。');
      return;
    }
  }
  console.error('  等待服务超时，日志：' + LOG);
  try { console.error(fs.readFileSync(LOG, 'utf8').split('\n').slice(-15).join('\n')); } catch (_) {}
  process.exitCode = 1;
}

main().catch((e) => {
  console.error('  启动失败：' + (e && e.message ? e.message : String(e)));
  process.exitCode = 1;
});
