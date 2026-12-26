'use strict';
/**
 * desktop.js — 独立桌面窗口（仅打包成 EXE 时启用）
 *
 * 双击 EXE 后：内部起本地服务 → 用系统自带的 Edge/Chrome 以「应用窗口」模式打开，
 * 没有地址栏、没有标签栏、没有工具栏，也不碰用户的默认浏览器（独立 user-data-dir）。
 * 关掉窗口后服务会在十几秒内自动退出，不留后台进程。
 *
 * 开发模式（node app/server.js）完全不加载这套逻辑，仍是普通浏览器访问。
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { execFile } = require('child_process');
const { IS_PKG, IS_ELECTRON, ROOT } = require('./paths');
const { DIRS } = require('./store');

const enabled = IS_PKG && process.env.YQ_DESKTOP !== '0';
// 日志跟随存档目录，切位置后不会继续往老地方 / C 盘写
const logFile = () => path.join(DIRS.data, 'app.log');

// 改成 GUI 子系统后没有控制台，所有 console 输出改写到 data/app.log，
// 避免无句柄写入报错，也方便出问题时排查。
if (IS_PKG) {
  const join = (a) => a.map((x) => (x && x.stack) ? x.stack : String(x)).join(' ');
  console.log = (...a) => log(join(a));
  console.info = (...a) => log(join(a));
  console.warn = (...a) => log('WARN ' + join(a));
  console.error = (...a) => log('ERROR ' + join(a));
}

let lastPing = Date.now();
let windowPid = 0;
let timer = null;
let stopping = false;

function log(msg) {
  // 纯开发模式由 server.js 自己打印到控制台，避免重复行、也不往项目里写日志
  if (!IS_PKG && !IS_ELECTRON) return;
  const line = `[${new Date().toLocaleString('zh-CN')}] ${msg}\n`;
  const LOG_FILE = logFile();
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    let size = 0;
    try { size = fs.statSync(LOG_FILE).size; } catch (_) {}
    if (size > 256 * 1024) fs.writeFileSync(LOG_FILE, '');   // 超过 256KB 就清空重写
    fs.appendFileSync(LOG_FILE, line, 'utf8');
  } catch (_) {}
}

function alertBox(msg) {
  if (process.platform !== 'win32') return;
  try {
    const ps = `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.MessageBox]::Show(${JSON.stringify(msg)}, '影签', 'OK', 'Error') | Out-Null`;
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', ps], { windowsHide: true }, () => {});
  } catch (_) {}
}

function alive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (_) { return false; }
}

function findBrowser() {
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const pf = process.env.ProgramFiles || 'C:\\Program Files';
  const la = process.env.LOCALAPPDATA || '';
  const list = [
    path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    la && path.join(la, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    la && path.join(la, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ].filter(Boolean);
  for (const p of list) {
    try { if (fs.existsSync(p)) return p; } catch (_) {}
  }
  return null;
}

function notePing() { lastPing = Date.now(); }

/**
 * @param {number} port 服务实际端口
 * @param {function} shutdown 关窗后的退出回调（会先 flush 数据）
 */
function launch(port, shutdown) {
  if (!enabled) return false;
  const browser = findBrowser();
  if (!browser) {
    const msg = '没有找到 Microsoft Edge 或 Chrome，无法打开应用窗口。\n详情见存档目录下的 app.log';
    log('找不到浏览器，桌面窗口启动失败');
    alertBox(msg);
    shutdown();
    return false;
  }

  const profile = path.join(DIRS.data, 'edge-profile');
  try { fs.mkdirSync(profile, { recursive: true }); } catch (_) {}

  const args = [
    `--app=http://127.0.0.1:${port}/`,
    `--user-data-dir=${profile}`,
    '--window-size=1440,900',
    '--no-first-run',
    '--no-default-browser-check',
    '--no-default-browser-check',
    '--disable-features=msEdgeSplitScreen,msWebOOUI',
    '--disable-background-networking',
  ];
  log(`启动独立窗口: ${browser} (端口 ${port})`);
  let child;
  try {
    child = spawn(browser, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    windowPid = child.pid || 0;
  } catch (e) {
    log('窗口启动异常: ' + e.message);
    alertBox('应用窗口启动失败：' + e.message);
    shutdown();
    return false;
  }

  // 窗口在 → 心跳持续更新；窗口关掉 → 心跳停止，十几秒后服务自动退出。
  // 兼容「启动器进程先退出、窗口由别的进程接管」的情况：只要心跳还在就不退。
  lastPing = Date.now();
  timer = setInterval(() => {
    if (stopping) return;
    const winAlive = alive(windowPid);
    if (winAlive) lastPing = Date.now();
    const idle = Date.now() - lastPing;
    if (idle > (winAlive ? 60000 : 12000)) {
      stopping = true;
      log('应用窗口已关闭，服务退出');
      clearInterval(timer);
      shutdown();
    }
  }, 2000);
  timer.unref && timer.unref();
  return true;
}

module.exports = { enabled, log, notePing, launch };
