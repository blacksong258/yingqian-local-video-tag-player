'use strict';
/**
 * dialog.js — 调起系统原生的「选择程序」对话框
 *
 * 网页里的 <input type="file"> 拿不到真实路径，所以这里由本地服务用 Windows
 * 自带的 WinForms 文件对话框选文件，再把绝对路径回传给页面。
 * 只在本机弹窗，不联网、不上传任何内容。
 *
 * 中文路径的坑：PowerShell 的 [Console]::Out.Write 走的是控制台代码页（中文系统是 GBK），
 * Node 按 UTF-8 读回来就会变成乱码，于是 D:\下载\PotPlayer\... 变成一堆问号，
 * 后端校验文件存在时必然失败。这里改成「PS 写 UTF-8 临时文件 → Node 读文件」，
 * 彻底绕开代码页问题。
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DIRS } = require('./store');

/** 用 -EncodedCommand 传脚本，避免中文标题在命令行里乱码 */
function runPowerShell(script, timeout = 150000) {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'win32') {
      reject(new Error('当前系统暂不支持系统文件对话框，请手动填写程序路径'));
      return;
    }
    const b64 = Buffer.from(String(script), 'utf16le').toString('base64');
    const child = spawn('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', b64],
      { windowsHide: true });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch (e) {}
      reject(new Error('等待选择超时（没有在对话框里选文件）'));
    }, timeout);
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { err += d.toString('utf8'); });
    child.on('error', (e) => { clearTimeout(timer); reject(new Error('无法调起系统对话框：' + e.message)); });
    child.on('close', () => {
      clearTimeout(timer);
      resolve({ out: out.trim(), err: err.trim() });
    });
  });
}

const OWNER = `
$owner = New-Object System.Windows.Forms.Form
$owner.Text = 'yq'
$owner.TopMost = $true
$owner.ShowInTaskbar = $false
$owner.FormBorderStyle = 'None'
$owner.Opacity = 0
$owner.Size = New-Object System.Drawing.Size(1,1)
$owner.StartPosition = 'CenterScreen'
$owner.Show()
`;

function tmpFile(tag) {
  // 跟随存档目录，不给 C 盘的系统 Temp 添垃圾
  let dir = path.join(DIRS.tmp, 'dialog');
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    dir = path.join(os.tmpdir(), 'yq-dialog');
    try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
  }
  return path.join(dir, `${tag}-${process.pid}-${Date.now()}.txt`);
}

function readOut(file) {
  try {
    const v = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim();
    return v;
  } catch (e) {
    return '';
  } finally {
    try { fs.unlinkSync(file); } catch (e) {}
  }
}

/** 选择一个可执行程序，返回绝对路径 */
async function pickExe(title) {
  const t = String(title || '选择播放器程序').replace(/'/g, '');
  const outFile = tmpFile('exe');
  const lit = outFile.replace(/\\/g, '\\\\').replace(/'/g, "''");
  const script = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
${OWNER}
$dlg = New-Object System.Windows.Forms.OpenFileDialog
$dlg.Title = '${t}'
$dlg.Filter = '程序 (*.exe)|*.exe|所有文件 (*.*)|*.*'
$dlg.CheckFileExists = $true
$dlg.Multiselect = $false
$dlg.RestoreDirectory = $true
$r = $dlg.ShowDialog($owner)
$owner.Close()
if ($r -eq [System.Windows.Forms.DialogResult]::OK) {
  [System.IO.File]::WriteAllText('${lit}', $dlg.FileName, (New-Object System.Text.UTF8Encoding($false)))
}
`;
  const { err } = await runPowerShell(script);
  const file = readOut(outFile);
  if (!file) {
    if (err) throw new Error('系统对话框出错：' + err.split(/\r?\n/)[0]);
    throw new Error('没有选择文件');
  }
  return file;
}

/** 选择一个文件夹（留给文件夹管理用） */
async function pickFolder(title) {
  const t = String(title || '选择文件夹').replace(/'/g, '');
  const outFile = tmpFile('dir');
  const lit = outFile.replace(/\\/g, '\\\\').replace(/'/g, "''");
  const script = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
${OWNER}
$dlg = New-Object System.Windows.Forms.FolderBrowserDialog
$dlg.Description = '${t}'
$dlg.ShowNewFolderButton = $true
$r = $dlg.ShowDialog($owner)
$owner.Close()
if ($r -eq [System.Windows.Forms.DialogResult]::OK) {
  [System.IO.File]::WriteAllText('${lit}', $dlg.SelectedPath, (New-Object System.Text.UTF8Encoding($false)))
}
`;
  const { err } = await runPowerShell(script);
  const dir = readOut(outFile);
  if (!dir) {
    if (err) throw new Error('系统对话框出错：' + err.split(/\r?\n/)[0]);
    throw new Error('没有选择文件夹');
  }
  return dir;
}

/** 从文件选择器里挑一个可执行程序；也用于「文件夹」以外需要路径的场合 */
module.exports = { pickExe, pickFolder };
