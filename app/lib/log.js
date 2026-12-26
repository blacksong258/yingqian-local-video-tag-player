'use strict';
/**
 * log.js — 诊断日志
 *
 * 打包成 pkg 时 desktop.js 会改写 console，所以直接 console 就能进 app.log；
 * 但 Electron 版没有这层改写，console 输出会丢进不可见的 stdout。
 * 这里统一按「Electron 就自己落盘」的方式处理，刮削/验证这类诊断信息才不会人间蒸发。
 */
const fs = require('fs');
const path = require('path');

const IS_ELECTRON = !!(process.versions && process.versions.electron);
const MAX_SIZE = 256 * 1024;

function line(msg) {
  const text = String(msg);
  try { console.log(text); } catch (_) { /* 无控制台 */ }
  if (!IS_ELECTRON) return;
  try {
    const { DIRS } = require('./store');
    const dir = DIRS.data;
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'app.log');
    let size = 0;
    try { size = fs.statSync(file).size; } catch (_) {}
    if (size > MAX_SIZE) fs.writeFileSync(file, '');
    fs.appendFileSync(file, `[${new Date().toLocaleString('zh-CN')}] ${text}\n`, 'utf8');
  } catch (_) { /* 写日志失败不影响主流程 */ }
}

module.exports = { line };
