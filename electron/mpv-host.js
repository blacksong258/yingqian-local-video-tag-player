'use strict';
/**
 * mpv-host.js — Electron 主进程里的 mpv 播放器宿主（完全内嵌方案）
 *
 * 结构：
 *   主窗口（影签 UI，Chromium 渲染）
 *     └── 画布窗口（BrowserWindow，透明无边框，setParentWindow 挂成子窗口）
 *           └── mpv.exe 用 --wid=<画布HWND> 把画面渲染进画布窗口
 *
 * 渲染进程把 .stage 的屏幕矩形发给主进程，主进程用 setBounds 让画布精确贴合；
 * 窗口移动/缩放/全屏时，渲染进程持续同步矩形，画面始终严丝合缝。
 */
const { app, BrowserWindow, ipcMain } = require('electron');
const { spawn } = require('child_process');
const net = require('net');
const path = require('path');
const fs = require('fs');

let mpv = null;
let ipc = null;
let canvas = null;
let parentWin = null;
let dockWin = null;      // 全屏控制条浮层（透明无边框子窗口，压在 mpv 画布之上）
let dockUrl = '';        // dock.html 的地址（本地 HTTP 服务）
let pipeName = null;
let seq = 0;
const pending = new Map();
let buf = '';
const listeners = new Set();
let lastRect = null;
let hwdecMode = 'd3d11va';
let spawnSeq = 0;   // 每次 spawn 递增，保证 IPC 管道名唯一（避免旧进程未死时名称冲突）

function mpvExe() {
  const candidates = [
    path.join(process.resourcesPath || '', 'mpv', 'mpv.exe'),
    path.join(path.dirname(process.execPath), 'mpv', 'mpv.exe'),
    path.join(__dirname, '..', 'bin', 'mpv', 'mpv.exe'),
  ];
  for (const c of candidates) { try { if (fs.existsSync(c)) return c; } catch (_) {} }
  return candidates[0];
}

function emit(payload) {
  for (const wc of listeners) {
    try { if (!wc.isDestroyed()) wc.send('mpvEvent', payload); } catch (_) {}
  }
}

function attachDataHandler(sock) {
  sock.on('data', (d) => {
    buf += d.toString();
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      let m;
      try { m = JSON.parse(line); } catch (_) { continue; }
      if (m.request_id && pending.has(m.request_id)) {
        pending.get(m.request_id)(m);
        pending.delete(m.request_id);
      } else if (m.event && m.event === 'property-change') {
        emit({ event: 'property', name: m.name, data: m.data });
      } else if (m.event) {
        emit({ event: m.event, props: m });
      }
    }
  });
}

function connectIpc() {
  // 每次重试都用全新的 socket：Node 的 socket 一旦 connect 失败就进入不可用状态，
  // 复用同一个 socket 反复 connect 会立即失败且不再触发 error，导致 Promise 永远悬着。
  return new Promise((resolve, reject) => {
    let tries = 0;
    const attempt = () => {
      tries += 1;
      const sock = new net.Socket();
      sock.setMaxListeners(0);
      attachDataHandler(sock);
      const onError = () => {
        try { sock.destroy(); } catch (_) {}
        if (tries < 60) setTimeout(attempt, 120);
        else reject(new Error('mpv ipc connect timeout'));
      };
      sock.once('error', onError);
      sock.once('connect', () => {
        sock.removeListener('error', onError);
        ipc = sock;
        resolve();
      });
      try { sock.connect(pipeName); } catch (_) { onError(); }
    };
    attempt();
  });
}

function cmd(command, ...args) {
  if (!ipc || ipc.destroyed) return Promise.resolve({ error: 'not-connected' });
  return new Promise((resolve) => {
    const id = ++seq;
    const timer = setTimeout(() => { if (pending.has(id)) { pending.delete(id); resolve({ error: 'timeout' }); } }, 8000);
    pending.set(id, (m) => { clearTimeout(timer); resolve(m); });
    try { ipc.write(JSON.stringify({ command: [command, ...args], request_id: id }) + '\n'); }
    catch (e) { clearTimeout(timer); pending.delete(id); resolve({ error: e.message }); }
  });
}

function get(prop) { return cmd('get_property', prop).then((r) => r.data); }
function set(prop, val) { return cmd('set_property', prop, val); }

function killMpv() {
  if (!mpv) return Promise.resolve();
  const p = mpv;
  // 标记成"我们自己关的"：换片/关页面时旧进程退出是正常现象，
  // 不能让界面弹出「播放内核异常退出」这种假警报。
  p.__yqKilled = true;
  try { cmd('quit').catch(() => {}); } catch (_) {}
  mpv = null; ipc = null; buf = ''; pending.clear();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    p.once('exit', finish);
    setTimeout(() => { try { if (p && !p.killed) p.kill(); } catch (_) {} }, 250);
    setTimeout(finish, 600); // 兜底：最多等 600ms，不让页面卡住
  });
}

async function spawnMpv(hwnd) {
  await killMpv();
  spawnSeq += 1;
  pipeName = '\\\\.\\pipe\\yingqian-mpv-' + process.pid + '-' + spawnSeq;
  // 鼠标/滚轮一律不交给 mpv：画布窗口已经做了鼠标穿透（setIgnoreMouseEvents），
  // 鼠标事件直接落到下面的网页上，由页面自己处理（点击暂停、滚轮滚动页面、进度条拖动）。
  // 如果这里再绑 MBTN_LEFT/WHEEL，一旦某些区域穿透失效就会出现"点一下暂停两次"、
  // "滚一下又调音量又不滚页面"的双重行为。
  const args = [
    '--no-config', '--idle=yes', '--force-window=yes',
    '--input-ipc-server=' + pipeName,
    '--hwdec=' + hwdecMode, '--vo=gpu',
    '--osd-level=0', '--no-osc', '--no-osd-bar', '--no-input-default-bindings',
    '--keep-open=yes', '--msg-level=all=error',
    // 不抢主窗口焦点、不接管键盘 —— 否则点过画面后，空格/方向键这些快捷键会失灵
    // 注意：mpv 0.40+ 已把 --focus-on-open 改名为 --focus-on（取值 never/open/all），
    //       写成旧名会让 mpv 直接报错退出，表现为整片黑屏、播不了。
    '--focus-on=never', '--no-input-vo-keyboard',
  ];
  if (hwnd) args.push('--wid=' + hwnd);
  mpv = spawn(mpvExe(), args, { windowsHide: false, stdio: ['ignore', 'pipe', 'pipe'] });
  const proc = mpv;
  let errBuf = '';
  if (mpv.stderr) mpv.stderr.on('data', (d) => { errBuf += d.toString().slice(-4000); });
  mpv.on('error', (e) => emit({ event: 'fatal', message: e.message }));
  mpv.on('exit', (code) => {
    emit({ event: 'exit', code, expected: !!proc.__yqKilled, err: errBuf.slice(-800) });
    // 只有退出的确实是当前这个进程，才清状态；否则会把新起的进程也清掉
    if (mpv === proc) { mpv = null; ipc = null; pending.clear(); }
  });
  await connectIpc();
  for (const [id, p] of [[1,'time-pos'],[2,'duration'],[3,'pause'],[4,'volume'],[5,'speed']]) {
    await cmd('observe_property', id, p);
  }
  return true;
}

/** 创建/复用画布窗口，挂到主窗口，返回其 HWND */
function ensureCanvas(mainWin) {
  parentWin = mainWin;
  if (canvas && !canvas.isDestroyed()) return;
  // ★ 必须保持 transparent: true。mpv 通过 --wid 在这个光秃秃的窗口里建自己的渲染子窗口，
  //   而 Chromium 的合成层会盖住它 —— 只有透明窗口（Chromium 不绘制不透明表面）才露得出来。
  //   实测：不透明画布 = 永远黑屏；透明画布 = 画面正常。
  canvas = new BrowserWindow({
    width: 640, height: 360,
    frame: false, transparent: true, skipTaskbar: true,
    resizable: false, focusable: false, show: false,
    backgroundColor: '#00000000',
    webPreferences: { nodeIntegration: false, contextIsolation: true },
  });
  try { canvas.setParentWindow(mainWin); } catch (_) {}
  // ★ 画布必须"鼠标穿透"：它盖在网页上，若不穿透，视频区里的点击/滚轮全被原生窗口吃掉
  //   （表现为进度条拖不动、点按钮没反应、滚轮滚不动页面）。穿透后 mpv 只负责画，交互全归网页。
  try { canvas.setIgnoreMouseEvents(true, { forward: true }); } catch (_) {}
  canvas.loadURL('data:text/html,<body style="margin:0;background:transparent"></body>');
}

function canvasHwnd() {
  if (!canvas || canvas.isDestroyed()) return null;
  const h = canvas.getNativeWindowHandle();
  if (!h || !h.length) return null;
  return process.arch === 'x64' ? Number(h.readBigInt64LE(0)) : h.readInt32LE(0);
}

/**
 * 全屏控制条浮层（dockWin）：
 * mpv 的画面是原生子窗口，永远盖在网页 DOM 之上 —— 全屏时网页里的控制条再怎么设 z-index 也压不住它。
 * 所以全屏控制条改由这个独立的透明无边框子窗口绘制：它和画布同为父窗口的子窗口，
 * 创建/显示顺序靠后并 moveAbove(画布)，就能浮在视频画面之上。
 * 全屏时视频区铺满整屏（不再给控制条留空），控制条以浮层形式叠在画面底部，2 秒无操作自动隐藏。
 */
function ensureDockWin() {
  if (dockWin && !dockWin.isDestroyed()) return dockWin;
  dockWin = new BrowserWindow({
    width: 800, height: 76,
    frame: false, transparent: true, backgroundColor: '#00000000',
    skipTaskbar: true, resizable: false, movable: false,
    minimizable: false, maximizable: false, focusable: false,
    show: false, hasShadow: false,
    webPreferences: { nodeIntegration: false, contextIsolation: true, backgroundThrottling: false },
  });
  try { if (parentWin && !parentWin.isDestroyed()) dockWin.setParentWindow(parentWin); } catch (_) {}
  dockWin.on('closed', () => { dockWin = null; });
  if (dockUrl) { try { dockWin.loadURL(dockUrl); } catch (_) {} }
  return dockWin;
}

/** 画布显示/重排后可能把自己抬到兄弟窗口最上面：只要浮层可见就重新压回画布之上 */
function raiseDockAboveCanvas() {
  try {
    if (dockWin && !dockWin.isDestroyed() && dockWin.isVisible() && canvas && !canvas.isDestroyed()) {
      dockWin.moveAbove(canvas.getMediaSourceId());
    }
  } catch (_) {}
}

/** 同步画布到视频区矩形：rect 是相对主窗口客户区的 {x,y,width,height}（CSS 像素） */
function syncRect(rect) {
  if (!canvas || canvas.isDestroyed() || !parentWin || parentWin.isDestroyed()) return;
  const r = {
    x: Math.max(0, Math.round(Number(rect.x) || 0)),
    y: Math.max(0, Math.round(Number(rect.y) || 0)),
    width: Math.max(32, Math.round(Number(rect.width) || 640)),
    height: Math.max(24, Math.round(Number(rect.height) || 360)),
  };
  lastRect = r;
  const base = parentWin.getContentBounds();
  const target = { x: base.x + r.x, y: base.y + r.y, width: r.width, height: r.height };
  // 子窗口坐标：用绝对屏幕坐标 setBounds（已用真实屏幕截图验证与 .stage 精确重合）
  try {
    // 画布已经在这个位置就别再 setBounds：播放中反复挪动原生窗口会让 mpv 画面跟着重排，
    // 表现为偶发卡顿 / 闪一下。前端每 250ms 会来问一次，位置没变时这里直接短路。
    const cur = canvas.getBounds();
    if (cur.x === target.x && cur.y === target.y && cur.width === target.width && cur.height === target.height) return;
    canvas.setBounds(target, false);
    // 只定位，不主动显示：由前端在视频真正加载完成后再调 mpv:show(true)，
    // 这样加载期间用户还能看到网页里的"加载中"提示，而不是一块黑屏。
    // （历史上这里自动 show 过一次，但配合尚未修复的 rect 通道问题导致整块画面不可见）
  } catch (_) {}
}

async function openFile(filePath) {
  // 等 IPC 真正就绪（spawn 后 connectIpc 可能刚返回，socket 还在缓冲）
  if (!ipc || ipc.destroyed) {
    for (let i = 0; i < 30 && (!ipc || ipc.destroyed); i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  // 统一成正斜杠：mpv 在 Windows 上对两种都支持，但反斜杠经多层 JSON 转义易出错
  const normalized = String(filePath || '').replace(/\\/g, '/');
  const res = await cmd('loadfile', normalized, 'replace');
  if (res && res.error && res.error !== 'success') {
    // 偶发：mpv 刚启动第一条命令丢失，重试一次
    await new Promise((r) => setTimeout(r, 200));
    return cmd('loadfile', normalized, 'replace');
  }
  return res;
}

function registerIpc(mainWinRef, port) {
  if (mainWinRef) parentWin = mainWinRef;
  if (port) dockUrl = 'http://127.0.0.1:' + port + '/dock.html';
  ipcMain.handle('mpv:attach', async (e, rect) => {
    const hlog = (s) => {
      try {
        const d = require('path').dirname(require('electron').app.getPath('userData'));
        require('fs').appendFileSync(require('path').join(d, 'mpv-debug.log'), new Date().toISOString() + ' ' + s + '\n');
      } catch (_) {}
      console.log('[mpv]', s);
    };
    hlog('attach start, mpv=' + !!(mpv && !mpv.killed) + ' ipc=' + !!(ipc && !ipc.destroyed));
    ensureCanvas(mainWinRef || parentWin || BrowserWindow.getFocusedWindow());
    hlog('canvas hwnd=' + canvasHwnd());
    const wc = e.sender;
    if (!listeners.has(wc)) { listeners.add(wc); wc.on('destroyed', () => listeners.delete(wc)); }
    if (rect) syncRect(rect);
    // ★ 必须先让画布可见，再启动 mpv。mpv 是通过 --wid 往这个 HWND 里创建子窗口渲染的，
    //   父窗口隐藏时它建出来的子窗口不会正常出画，之后再把父窗口显示出来也是全黑。
    if (canvas && !canvas.isDestroyed() && !canvas.isVisible()) {
      try { canvas.show(); } catch (_) {}
    }
    raiseDockAboveCanvas();
    if (!mpv || !ipc) { hlog('spawning'); await spawnMpv(canvasHwnd()); hlog('spawn done'); }
    hlog('attach done visible=' + (canvas && !canvas.isDestroyed() ? canvas.isVisible() : 'gone')
      + ' bounds=' + JSON.stringify(canvas && !canvas.isDestroyed() ? canvas.getBounds() : null));
    return { ok: true };
  });
  ipcMain.handle('mpv:rect', async (_e, rect) => { syncRect(rect); return { ok: true }; });
  ipcMain.handle('mpv:show', async (_e, visible) => {
    if (canvas && !canvas.isDestroyed()) {
      try { visible ? canvas.show() : canvas.hide(); } catch (_) {}
      if (visible) raiseDockAboveCanvas();
    }
    return { ok: true };
  });
  ipcMain.handle('mpv:open', async (_e, file) => { await openFile(file); return { ok: true }; });
  ipcMain.handle('mpv:cmd', async (_e, c, args) => cmd(c, ...(args || [])));
  ipcMain.handle('mpv:get', async (_e, p) => ({ data: await get(p) }));
  ipcMain.handle('mpv:set', async (_e, p, v) => set(p, v));
  ipcMain.handle('mpv:ready', async () => ({ ok: !!(ipc && !ipc.destroyed) }));
  ipcMain.handle('mpv:hwdec', async (_e, mode) => {
    hwdecMode = mode || 'd3d11va';
    // 运行时直接切换（mpv 会重建解码器，当前片立即生效）；下次启动也用新模式
    await set('hwdec', hwdecMode);
    return { ok: true, mode: hwdecMode };
  });
  /** 截图：把当前帧存到存档目录下的 screenshots/，不写程序目录、不写 C 盘 */
  ipcMain.handle('mpv:screenshot', async (_e, baseDir, fileName) => {
    const dir = path.join(String(baseDir || ''), 'screenshots');
    try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const safe = String(fileName || 'shot').replace(/[\\/:*?"<>|]/g, '').slice(0, 48);
    const full = path.join(dir, `${safe}-${stamp}.png`);
    const r = await cmd('screenshot-to-file', full.replace(/\\/g, '/'), 'video');
    return { ok: true, path: full, result: r };
  });
  /**
   * 全屏控制条浮层：
   *   { show: true, rect }            显示/定位，并恢复接收鼠标（取消透传）
   *   { show: false, passive: true }  空闲隐藏：窗口留在屏幕上（内容已淡出透明），只把鼠标设为透传
   *       ★ 不能 hide() 窗口：Windows 下 focusable:false 的子窗口一旦 hide 再 showInactive，
   *         Chromium 会把之后的 mousedown 吞掉（pointerdown 收不到，只剩 pointermove/pointerup），
   *         表现就是全屏时进度条能点跳、拖不动、按钮偶尔点不动（用户反馈的 bug）。
   *   { show: false }                 退出全屏 / 离开播放页：真正收起 —— 直接销毁窗口（下次进全屏重新建），
   *       同样是为了绕开上面那个「隐藏后重新显示」的系统/Chromium 状态问题。
   */
  ipcMain.handle('mpv:dock', async (_e, opt) => {
    const o = opt || {};
    if (!o.show) {
      if (o.passive) {
        if (dockWin && !dockWin.isDestroyed() && dockWin.isVisible()) {
          try { dockWin.setIgnoreMouseEvents(true, { forward: true }); } catch (_) {}
        }
        return { ok: true };
      }
      if (dockWin && !dockWin.isDestroyed()) {
        try { dockWin.destroy(); } catch (_) { try { dockWin.hide(); } catch (__) {} }
      }
      dockWin = null;
      return { ok: true };
    }
    if (!parentWin || parentWin.isDestroyed()) return { ok: false };
    const w = ensureDockWin();
    const r = o.rect || {};
    const base = parentWin.getContentBounds();
    const width = Math.max(200, Math.round(Number(r.width) || base.width));
    const height = Math.max(40, Math.round(Number(r.height) || 76));
    const x = Math.max(0, Math.round(Number(r.x) || 0));
    const y = Math.max(0, Math.round(Number(r.y) || 0));
    const target = { x: base.x + x, y: base.y + y, width, height };
    try {
      const cur = w.getBounds();
      if (cur.x !== target.x || cur.y !== target.y || cur.width !== target.width || cur.height !== target.height) {
        w.setBounds(target, false);
      }
    } catch (_) {}
    // 空闲时是鼠标透传状态（点击落到视频画面），唤醒后要恢复成可交互
    try { w.setIgnoreMouseEvents(false); } catch (_) {}
    if (!w.isVisible()) { try { w.showInactive(); } catch (_) {} }
    // 画布可能后显示把自己抬到最上面：每次显示浮层都重新压回画布之上
    raiseDockAboveCanvas();
    return { ok: true };
  });
  ipcMain.handle('mpv:destroy', async () => {
    killMpv();
    if (canvas && !canvas.isDestroyed()) { try { canvas.hide(); } catch (_) {} }
    if (dockWin && !dockWin.isDestroyed()) { try { dockWin.destroy(); } catch (_) {} }
    dockWin = null;
    return { ok: true };
  });
}

module.exports = { registerIpc, mpvExe, killMpv, canvasHwnd };
