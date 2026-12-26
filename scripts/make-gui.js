'use strict';
/**
 * make-gui.js — 把 pkg 生成的控制台 EXE 改成窗口程序（隐藏黑色控制台窗口）
 *
 * pkg 打出来的 PE 文件是 CUI 子系统（Subsystem=3），双击会闪出一个黑框。
 * 这里只改 PE Optional Header 里的 Subsystem 字段为 2（WINDOWS_GUI），
 * 其它字节一律不动；EXE 未做 Authenticode 签名，所以不涉及签名失效问题。
 *
 * 用法：node scripts/make-gui.js dist/影签.exe
 */
const fs = require('fs');
const file = process.argv[2];
if (!file) { console.error('用法: node scripts/make-gui.js <exe路径>'); process.exit(1); }

const buf = fs.readFileSync(file);
if (buf.toString('ascii', 0, 2) !== 'MZ') throw new Error('不是有效的 PE 文件（缺少 MZ）');
const pe = buf.readUInt32LE(0x3c);
if (buf.toString('ascii', pe, pe + 4) !== 'PE\0\0') throw new Error('不是有效的 PE 文件（缺少 PE 签名）');

const opt = pe + 24;                       // 4 字节 PE 签名 + 20 字节 COFF 头
const magic = buf.readUInt16LE(opt);
if (magic !== 0x10b && magic !== 0x20b) throw new Error('未知 Optional Header Magic: 0x' + magic.toString(16));
const subOff = opt + 68;                   // Subsystem 字段（PE32 / PE32+ 都是 +68）
const before = buf.readUInt16LE(subOff);
if (before === 2) { console.log('已经是 GUI 子系统，无需修改'); process.exit(0); }
if (before !== 3) console.warn('注意：原子系统值是 ' + before + '（预期 3=CUI）');

buf.writeUInt16LE(2, subOff);
fs.writeFileSync(file, buf);
console.log(`PE 子系统: ${before} (CUI) → 2 (GUI)，双击不再弹黑框`);
