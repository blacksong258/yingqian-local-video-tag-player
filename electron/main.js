'use strict';
/**
 * 影签 · 独立桌面程序（Electron 主进程）
 *
 * 自带 Chromium 内核，完全不依赖系统浏览器，也不打开默认浏览器。
 * 本地 HTTP 服务直接跑在主进程里（复用 app/server.js 源码），窗口关掉即整体退出。
 * 绿色版：bin/ 和 data/ 都在 exe 所在目录，整个文件夹拷走即可迁移。
 */
const { app, BrowserWindow, Menu, shell, session, ipcMain } = require('electron');
const path = require('path');
const mpvHost = require('./mpv-host');

const ROOT = path.dirname(app.getPath('exe'));
process.env.YQ_ROOT = ROOT;
process.env.YQ_DESKTOP = '0';   // 不走「系统 Edge 应用窗口」那套逻辑
process.env.AUTO_OPEN = '0';    // 不打开默认浏览器
process.env.PORT = '0';         // 让系统分配空闲端口，绝不和其它实例撞端口

/* ------------------------------------------------------------------
 * 关键：Electron 默认会把 userData / Cache / GPUCache / Local Storage /
 * crash dumps 全部写到 C:\Users\<你>\AppData\Roaming\<应用名>。
 * 这里在 app ready 之前把所有这些路径重定向到「影签存档」目录，
 * 于是整个程序（含 Chromium 缓存）只往 exe 旁边（或用户自选的位置）写，
 * 不在 C 盘 AppData 里留任何东西。
 * ------------------------------------------------------------------ */
const datadir = require(path.join(__dirname, 'app', 'lib', 'datadir.js'));
const DATA_DIR = datadir.current();
const USER_DATA = path.join(DATA_DIR, 'electron-userdata');
const setPath = (name, value) => { try { app.setPath(name, value); } catch (_) {} };
setPath('userData', USER_DATA);
setPath('sessionData', path.join(USER_DATA, 'session'));
setPath('userCache', path.join(USER_DATA, 'cache'));
setPath('logs', path.join(DATA_DIR, 'logs'));
setPath('crashDumps', path.join(DATA_DIR, 'crashdumps'));
// 关掉 Chromium 的着色器磁盘缓存（它有时会绕过 userData 写到别处）
app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');
// 稳妥渲染：虚拟机 / 远程桌面 / 老显卡上 Chromium 的 GPU 进程会直接崩掉，
// 表现为「双击图标没反应」或「闪一下白屏就退出」。播放由独立的 mpv 窗口负责，
// 不受影响，所以这里统一走软件渲染，优先保证一定能打开。
// 注意：只调 disableHardwareAcceleration() 不够，GPU 子进程仍会拉起并 exit_code=5
// 把整个程序 FATAL 掉，必须同时指定 in-process-gpu。
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-gpu');
app.commandLine.appendSwitch('use-gl', 'swiftshader');
app.commandLine.appendSwitch('in-process-gpu');

let readyPort = null;
let appReady = false;
let win = null;

/* ---------- 实例状态记录：用于识别「僵尸进程占着单开锁」 ---------- */
const fsSync = require('fs');
const httpMod = require('http');
const STATE_FILE = path.join(USER_DATA, 'instance.json');

function writeState(port) {
  try {
    fsSync.mkdirSync(USER_DATA, { recursive: true });
    fsSync.writeFileSync(STATE_FILE, JSON.stringify({ pid: process.pid, port: port || 0, pending: !port, ts: Date.now() }));
  } catch (_) {}
}
function readState() {
  try { return JSON.parse(fsSync.readFileSync(STATE_FILE, 'utf8')); } catch (_) { return null; }
}
function clearState() {
  const st = readState();
  if (!st || st.pid === process.pid) { try { fsSync.unlinkSync(STATE_FILE); } catch (_) {} }
}
function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
/** 探测某个端口上的影签服务是否真的活着 */
function probeInstance(port, cb) {
  let done = false;
  const finish = (v) => { if (!done) { done = true; cb(v); } };
  try {
    const req = httpMod.get({ host: '127.0.0.1', port, path: '/api/app/ping', timeout: 900 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; if (body.length > 2048) req.destroy(); });
      res.on('end', () => finish(res.statusCode === 200 && /yingqian/.test(body)));
    });
    req.on('timeout', () => { req.destroy(); finish(false); });
    req.on('error', () => finish(false));
  } catch (_) { finish(false); }
}
/** 让活着的那一个实例把窗口拉到前面，然后自己退出 */
function focusExisting(port) {
  try {
    const req = httpMod.request({
      host: '127.0.0.1', port, path: '/api/app/focus', method: 'POST',
      headers: { 'x-yq-focus': '1', 'content-length': 0 }, timeout: 1200,
    }, (res) => { res.resume(); res.on('end', () => app.quit()); });
    req.on('timeout', () => { req.destroy(); app.quit(); });
    req.on('error', () => app.quit());
    req.end();
  } catch (_) { app.quit(); }
}
// 先记下「正在启动」放到 startApp 里做：这里不能写，
// 否则拿不到锁的进程一启动就覆盖了上一个实例留下的状态，没法判断谁还活着。

/* ------------------------------------------------------------------
 * 过 Cloudflare / 人机验证：实现在 cf-login.js（服务端也会调用同一个模块）
 * ------------------------------------------------------------------ */
ipcMain.handle('yq:cf-login', async (_e, opts = {}) => {
  try {
    const mod = require('./cf-login.js');
    const started = await mod.start(opts);
    if (!started || !started.ok) return started || { ok: false, error: '无法打开验证窗口' };
    // 老接口语义：一次调用直接拿到结果。窗口结束后返回
    for (let i = 0; i < 200; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => setTimeout(r, 1500));
      const st = mod.getState();
      if (!st.busy) return st.result || { ok: false, error: '验证窗口已关闭' };
    }
    return { ok: false, error: '验证超时' };
  } catch (e) { return { ok: false, error: e.message }; }
});

function createWindow(port) {
  if (win) return;
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 620,
    title: '影签 · 本地视频标签库',
    icon: path.join(__dirname, 'icon.ico'),
    backgroundColor: '#0f1117',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      spellcheck: false,
      preload: path.join(__dirname, 'preload.js'),
    },
  });
  Menu.setApplicationMenu(null);
  win.once('ready-to-show', () => win.show());
  // 页面里的外链用系统浏览器打开，不在应用窗口里乱跳
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url) && url.indexOf('127.0.0.1') < 0) {
      shell.openExternal(url);
      return { action: 'deny' };
    }
    return { action: 'allow' };
  });
  // mpv 播放器 IPC（画布窗口在首次 attach 时惰性创建）
  try { mpvHost.registerIpc(win, port); } catch (e) { console.error('[mpv] register failed', e.message); }
  win.loadURL(`http://127.0.0.1:${port}/`);
  win.on('closed', () => { try { mpvHost.killMpv(); } catch (_) {} win = null; });
  // 主窗口移动/缩放时，让渲染进程重算视频区矩形并同步画布
  const syncCanvas = () => { try { if (win && !win.isDestroyed()) win.webContents.send('mpv:resync'); } catch (_) {} };
  win.on('move', syncCanvas);
  win.on('resize', syncCanvas);
  win.on('restore', syncCanvas);
  win.on('enter-full-screen', () => { syncCanvas(); setTimeout(syncCanvas, 120); setTimeout(syncCanvas, 400); });
  win.on('leave-full-screen', () => { syncCanvas(); setTimeout(syncCanvas, 120); setTimeout(syncCanvas, 400); });
  win.on('maximize', syncCanvas);
  win.on('unmaximize', syncCanvas);
  win.on('minimize', () => { try { const c = require('electron').BrowserWindow.getAllWindows(); } catch (_) {} });
}

// server.js 在 require 时就会启动并发出端口
process.on('yingqian-ready', (port) => {
  readyPort = port;
  writeState(port);
  if (appReady) createWindow(port);
});

function focusWin() {
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
    win.focus();
  }
}
process.on('yingqian-focus', focusWin);

function startApp(forced) {
  if (forced) console.log('  (检测到上次残留实例未响应，已跳过单开锁直接启动)');
  writeState(0);            // 先占位，避免同一秒连点两次各起一个
  app.on('second-instance', focusWin);
  app.whenReady().then(() => {
    appReady = true;
    if (readyPort) createWindow(readyPort);
  });
  require('./app/server.js');
}

/* ------------------------------------------------------------------
 * 单开：正常情况只允许一个实例。
 * 但异常退出（或进程被沙箱/任务管理器的 Job 对象挂住杀掉一半）会留下
 * 「僵尸进程」占着单开锁却不响应请求，表现为：双击桌面图标毫无反应。
 * 所以拿不到锁时先探测上次记录的服务端口：
 *   - 有响应 → 说明真有一个实例活着，把它的窗口拉到前面，自己退出
 *   - 无响应 → 判定为僵尸残留，跳过单开锁照常启动
 * ------------------------------------------------------------------ */
const gotLock = app.requestSingleInstanceLock();
if (gotLock) {
  startApp(false);
} else {
  const st = readState();
  if (st && st.pending && st.pid !== process.pid && pidAlive(st.pid)) {
    // 另一次启动正在进行中（还没拿到端口），让它去启动
    app.quit();
  } else if (st && st.port) {
    probeInstance(st.port, (alive) => {
      if (alive) focusExisting(st.port);
      else startApp(true);
    });
  } else {
    startApp(true);
  }
}

app.on('window-all-closed', () => { clearState(); app.quit(); });
app.on('activate', () => { if (appReady && readyPort && !win) createWindow(readyPort); });
