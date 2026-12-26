'use strict';
/**
 * paths.js — 统一的根目录定位
 *
 * 开发模式：node app/server.js → ROOT = 项目根（app/ 的上一级）
 * 打包模式（pkg）：process.pkg 存在，process.execPath 指向 exe 本体
 *   → ROOT = exe 所在目录。用户数据（data/）与工具（bin/ffmpeg.exe）都放 exe 旁边，
 *   这样应用是"绿色"的：整个文件夹拷到哪都能跑，删掉文件夹即卸载。
 *   静态页面（app/public）则打进 exe 内部的只读快照，仍用 __dirname 访问。
 */
const path = require('path');

const IS_PKG = !!process.pkg;
const IS_ELECTRON = !!(process.versions && process.versions.electron);
// Electron 版：主进程把 exe 所在目录通过 YQ_ROOT 传进来（绿色版数据放在 exe 旁边）
const ROOT = IS_PKG
  ? path.dirname(process.execPath)
  : (IS_ELECTRON && process.env.YQ_ROOT)
    ? process.env.YQ_ROOT
    : path.resolve(__dirname, '..', '..');

module.exports = { IS_PKG, IS_ELECTRON, ROOT };
