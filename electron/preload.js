'use strict';
/**
 * preload.js — 渲染进程与 mpv 主进程模块之间的安全桥
 * 前端通过 window.Mpv 调用，不接触 Node/Electron API。
 */
const { contextBridge, ipcRenderer } = require('electron');

const listeners = new Map();

// 抓取/验证类的一次性能力（刮削站点被 Cloudflare 拦住时用）
contextBridge.exposeInMainWorld('Yq', {
  cfLogin(payload) { return ipcRenderer.invoke('yq:cf-login', payload || {}); },
});

contextBridge.exposeInMainWorld('Mpv', {
  available: true,
  /** 订阅 mpv 事件（time-pos/duration/pause/volume/speed/结束等），返回取消函数 */
  onEvent(fn) {
    const handler = (_e, payload) => { try { fn(payload); } catch (_) {} };
    ipcRenderer.on('mpvEvent', handler);
    const off = () => { ipcRenderer.removeListener('mpvEvent', handler); };
    return off;
  },
  /** 让主进程把 mpv 画布挂到指定的屏幕矩形（相对主窗口客户区） */
  async attach(rect) { return ipcRenderer.invoke('mpv:attach', rect); },
  /** 同步画布矩形（相对主窗口客户区，CSS 像素） */
  async rect(rect) { return ipcRenderer.invoke('mpv:rect', rect); },
  /** 显示 / 隐藏画布窗口 */
  async show(visible) { return ipcRenderer.invoke('mpv:show', visible); },
  /** 主窗口移动/缩放/全屏切换时，主进程会通知重新对齐画布 */
  onResync(fn) {
    const handler = () => { try { fn(); } catch (_) {} };
    ipcRenderer.on('mpv:resync', handler);
    return () => { ipcRenderer.removeListener('mpv:resync', handler); };
  },
  /** 打开视频文件（绝对路径） */
  async open(file) { return ipcRenderer.invoke('mpv:open', file); },
  /** 发任意 mpv 命令 */
  async cmd(command, args) { return ipcRenderer.invoke('mpv:cmd', command, args); },
  /** 读属性 */
  async get(prop) { return ipcRenderer.invoke('mpv:get', prop); },
  /** 写属性 */
  async set(prop, value) { return ipcRenderer.invoke('mpv:set', prop, value); },
  /** 等待 mpv 就绪 */
  async ready() { return ipcRenderer.invoke('mpv:ready'); },
  /** 切换硬解模式（d3d11va / nvenc / no） */
  async hwdec(mode) { return ipcRenderer.invoke('mpv:hwdec', mode); },
  /** 截图到存档目录，返回 { ok, path } */
  async screenshot(baseDir, fileName) { return ipcRenderer.invoke('mpv:screenshot', baseDir, fileName); },
  /** 销毁 mpv */
  async destroy() { return ipcRenderer.invoke('mpv:destroy'); },
  /** 全屏控制条浮层：{ show, rect:{x,y,width,height} }（rect 相对主窗口客户区，CSS 像素） */
  async dock(opt) { return ipcRenderer.invoke('mpv:dock', opt || {}); },
});
