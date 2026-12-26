'use strict';
/**
 * media.js — 本地视频流服务
 *  1) direct：浏览器原生支持的容器 + 编码 → 直接按 Range 输出原文件，可自由拖动
 *  2) mse   ：TS / MKV / AVI 等 → ffmpeg 按「时间分段」转封装，前端用 MSE 拼接
 *             （总时长取自 ffprobe，进度条显示真实长度，可任意拖动）
 *  3) live  ：MSE 不可用时的兜底，整段实时转封装推流（无时长、不可拖动）
 */
const { spawn } = require('child_process');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { Transform } = require('stream');
const { ROOT } = require('./paths');
const { DIRS } = require('./store');

function firstExisting(list) {
  for (const p of list) {
    try {
      if (p && fs.existsSync(p)) return p;
    } catch (_) {}
  }
  return null;
}

function resolveTools() {
  const ffmpeg = firstExisting([
    process.env.FFMPEG_PATH,
    path.join(ROOT, 'bin', 'node_modules', 'ffmpeg-static', 'ffmpeg.exe'),
    path.join(ROOT, 'bin', 'ffmpeg.exe'),
    path.join(ROOT, 'bin', 'ffmpeg'),
  ]);
  const ffprobe = firstExisting([
    process.env.FFPROBE_PATH,
    path.join(ROOT, 'bin', 'node_modules', 'ffprobe-static', 'bin', 'win32', 'x64', 'ffprobe.exe'),
    path.join(ROOT, 'bin', 'ffprobe.exe'),
    path.join(ROOT, 'bin', 'ffprobe'),
  ]);
  return { ffmpeg, ffprobe };
}

const TOOLS = resolveTools();

const MIME = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime',
  '.webm': 'video/webm', '.ogv': 'video/ogg', '.mkv': 'video/x-matroska',
  '.ts': 'video/mp2t', '.m2ts': 'video/mp2t', '.mts': 'video/mp2t',
  '.avi': 'video/x-msvideo', '.wmv': 'video/x-ms-wmv', '.flv': 'video/x-flv',
};

const NATIVE_EXT = ['.mp4', '.m4v', '.webm', '.ogv', '.mov'];
const COPY_A = new Set(['aac', 'mp3', 'opus']);
// 浏览器（Edge/Chrome）能直接解码的视频编码；h264 可以无损转封装，其它需要转码
const BROWSER_V = new Set(['h264']);
const BROWSER_A = new Set(['aac', 'mp3']);

function probe(filePath) {
  return new Promise((resolve) => {
    if (!TOOLS.ffprobe) return resolve(null);
    const args = ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', filePath];
    const child = spawn(TOOLS.ffprobe, args, { windowsHide: true });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { err += d.toString(); });
    const timer = setTimeout(() => { try { child.kill(); } catch (_) {} }, 20000);
    child.on('close', () => {
      clearTimeout(timer);
      try {
        const j = JSON.parse(out);
        const v = (j.streams || []).find((s) => s.codec_type === 'video');
        const a = (j.streams || []).find((s) => s.codec_type === 'audio');
        const dur = Number(j.format && j.format.duration) || Number(v && v.duration) || 0;
        let fps = 0;
        if (v && v.r_frame_rate && v.r_frame_rate !== '0/0') {
          const [n, d] = v.r_frame_rate.split('/').map(Number);
          if (d) fps = Math.round((n / d) * 100) / 100;
        }
        resolve({
          duration: Math.round(dur),
          width: v ? v.width : 0,
          height: v ? v.height : 0,
          fps,
          vcodec: v ? v.codec_name : '',
          vprofile: v ? String(v.profile || '') : '',
          vlevel: v ? Number(v.level) || 0 : 0,
          acodec: a ? a.codec_name : '',
          aprofile: a ? String(a.profile || '') : '',
          container: (j.format && j.format.format_name) || '',
          ok: true,
        });
      } catch (e) {
        resolve({ ok: false, error: err.slice(0, 300) });
      }
    });
    child.on('error', () => resolve(null));
  });
}

/* ---------------- 编码串（MSE 需要） ---------------- */
const AVC_PROFILE_IDC = {
  'constrained baseline': 66, baseline: 66, main: 77, extended: 88,
  high: 100, 'high 10': 110, 'high 4:2:2': 122, 'high 4:4:4': 144,
};

function hex2(n) { return Math.max(0, Math.min(255, n | 0)).toString(16).padStart(2, '0').toUpperCase(); }

/** h264 → avc1.PPCCLL */
function avc1(info) {
  const idc = AVC_PROFILE_IDC[String(info.vprofile || '').toLowerCase()] || 100;
  let level = info.vlevel || 0;
  if (!level) {
    const h = info.height || 720;
    level = h <= 720 ? 31 : h <= 1080 ? 40 : 51;
  }
  return `avc1.${hex2(idc)}00${hex2(level)}`;
}

/** aac → mp4a.40.2 (LC) / 40.5 (HE) */
function aacString(info) {
  const p = String(info.aprofile || '').toLowerCase();
  if (p.includes('he-aacv2') || p.includes('hev2')) return 'mp4a.40.29';
  if (p.includes('he-aac') || p.includes('hev1')) return 'mp4a.40.5';
  return 'mp4a.40.2';
}

function transcodeLevel(info) {
  const h = info && info.height ? info.height : 720;
  const fps = (info && info.fps) || 25;
  if (h <= 720) return '3.1';
  if (h <= 1080) return fps > 30 ? '4.2' : '4.0';
  return '5.1';
}

/* ---------------- 解码 / 编码能力（对齐 PotPlayer 的硬解思路） ---------------- */
const HW = {
  ready: false,
  hwaccels: [],
  encoder: '',      // h264_nvenc / h264_qsv / h264_amf / ''（软件）
  decoder: '',      // d3d11va / dxva2 / ''
  checkedAt: 0,
};

/** 用户选项：decode=auto|hw|sw，perfMode=fast|balanced|quality */
const OPTIONS = { decode: 'auto', perfMode: 'balanced' };
function setOptions(opts) {
  if (!opts) return;
  if (opts.decode) OPTIONS.decode = String(opts.decode);
  if (opts.perfMode) OPTIONS.perfMode = String(opts.perfMode);
}
function options() { return { ...OPTIONS, ...hwSummary() }; }
function hwSummary() {
  const hwOn = OPTIONS.decode !== 'sw';
  return {
    encoder: hwOn ? HW.encoder : '',
    decoder: OPTIONS.decode === 'hw' ? HW.decoder : '',
    // 本机是否具备硬解能力（与当前是否启用无关，设置页要据此给用户提示）
    decoderAvailable: hwOn ? HW.decoder : '',
    hwaccels: HW.hwaccels,
    probed: HW.ready,
  };
}

const PROFILES = {
  fast: {
    label: '流畅优先',
    x264: ['-preset', 'ultrafast', '-crf', '26', '-tune', 'zerolatency'],
    nvenc: ['-preset', 'p1', '-rc', 'vbr', '-cq', '26', '-b:v', '0'],
    qsv: ['-preset', 'veryfast', '-global_quality', '26'],
    amf: ['-quality', 'speed', '-rc', 'cqp', '-qp_i', '26', '-qp_p', '26'],
  },
  balanced: {
    label: '平衡（推荐）',
    x264: ['-preset', 'veryfast', '-crf', '23'],
    nvenc: ['-preset', 'p4', '-rc', 'vbr', '-cq', '23', '-b:v', '0'],
    qsv: ['-preset', 'medium', '-global_quality', '23'],
    amf: ['-quality', 'balanced', '-rc', 'cqp', '-qp_i', '23', '-qp_p', '23'],
  },
  quality: {
    label: '画质优先',
    x264: ['-preset', 'medium', '-crf', '20'],
    nvenc: ['-preset', 'p6', '-rc', 'vbr', '-cq', '20', '-b:v', '0'],
    qsv: ['-preset', 'slow', '-global_quality', '20'],
    amf: ['-quality', 'quality', '-rc', 'cqp', '-qp_i', '20', '-qp_p', '20'],
  },
};

function runFfmpeg(args, timeout = 15000) {
  return new Promise((resolve) => {
    if (!TOOLS.ffmpeg) return resolve({ ok: false, code: -1, err: 'no ffmpeg' });
    let err = '';
    let out = '';
    const child = spawn(TOOLS.ffmpeg, args, { windowsHide: true });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} }, timeout);
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('error', () => { clearTimeout(timer); resolve({ ok: false, code: -1, err, out }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, code, err, out }); });
  });
}

/** 探测本机可用的硬件编解码器（只跑一次，失败就退回软件） */
async function probeHw(force) {
  if (HW.ready && !force) return hwSummary();
  // -hwaccels 的清单打在 stdout 上，编码器测试的错误信息在 stderr 上，两边都要收
  const accel = await runFfmpeg(['-hide_banner', '-hwaccels'], 8000);
  HW.hwaccels = String((accel.out || '') + '\n' + (accel.err || '')).split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s && !/^hardware/i.test(s) && !/^additional/i.test(s) && /^[a-z0-9_]+$/i.test(s));
  const test = ['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30', '-frames:v', '4', '-an', '-f', 'null', '-'];
  HW.encoder = '';
  for (const enc of ['h264_nvenc', 'h264_qsv', 'h264_amf']) {
    const r = await runFfmpeg(['-hide_banner', '-loglevel', 'error', ...test, '-c:v', enc], 12000);
    if (r.ok) { HW.encoder = enc; break; }
  }
  HW.decoder = HW.hwaccels.includes('d3d11va') ? 'd3d11va' : (HW.hwaccels.includes('dxva2') ? 'dxva2' : '');
  HW.ready = true;
  HW.checkedAt = Date.now();
  return hwSummary();
}

/** MSE 声明用的 level：硬件编码器对 level 很挑（NVENC 只接受 4.2 / 5.1），
 *  所以按实际编码器给一个它一定支持的值，保证 mime 与码流一致。 */
function mseLevel(info) {
  const enc = hwSummary().encoder;
  if (enc === 'h264_nvenc') return (info && info.height > 1080) ? '5.1' : '4.2';
  return transcodeLevel(info);
}

function profileOf() {
  return PROFILES[OPTIONS.perfMode] || PROFILES.balanced;
}

/** 硬件解码参数（放在 -i 之前） */
function hwDecodeArgs() {
  if (OPTIONS.decode !== 'hw' || !HW.decoder) return [];
  return ['-hwaccel', HW.decoder];
}

/** 视频编码参数：能用硬件就硬件，否则 libx264 */
function videoEncodeArgs(plan) {
  if (plan.vCopy) return ['-c:v', 'copy'];
  const prof = profileOf();
  const kind = hwSummary().encoder;
  const common = ['-pix_fmt', 'yuv420p', '-profile:v', 'high', '-level:v', plan.level || '4.0'];
  if (kind === 'h264_nvenc') {
    const nvLevel = ['4.2', '5.1', '5.2', '6.0', '6.1'].includes(String(plan.level)) ? plan.level : '4.2';
    return ['-c:v', 'h264_nvenc', ...prof.nvenc, '-pix_fmt', 'yuv420p', '-profile:v', 'high', '-level:v', nvLevel];
  }
  if (kind === 'h264_qsv') return ['-c:v', 'h264_qsv', ...prof.qsv, ...common];
  if (kind === 'h264_amf') return ['-c:v', 'h264_amf', ...prof.amf, ...common];
  return ['-c:v', 'libx264', ...prof.x264, ...common];
}

/**
 * 播放方案
 *  mode: direct | mse-copy | mse-transcode | live
 */
function playPlan(ext, info) {
  // 没有可靠的时长信息时无法切分段，只能整段推流兜底
  if (!info || !info.ok || !info.duration) {
    return { mode: 'live', vCopy: false, aCopy: false, aacBsf: false, mime: 'video/mp4', duration: 0 };
  }

  // 首选「实时转码」：任何编码统一转成 H.264 + AAC，播放表现最稳定。
  // 有硬件编码器时 videoEncodeArgs 会自动走 NVENC / QSV / AMF，CPU 占用很低。
  // 用户仍可在「播放方式」里手动改成直出 / 转封装 / 兼容模式。
  const level = mseLevel(info);
  return {
    mode: 'mse-transcode',
    mime: `video/mp4; codecs="avc1.6400${hex2({ '3.1': 31, '4.0': 40, '4.2': 42, '5.1': 51 }[level])},mp4a.40.2"`,
    duration: info.duration,
    vCopy: false, aCopy: false, aacBsf: false, level,
    reason: '首选实时转码（统一 H.264 + AAC，播放最稳）',
  };
}

/**
 * 用户手工指定播放方式（右键「播放方式」/ 播放页切换）
 *  force: auto | direct | copy | transcode | live
 */
function forcePlan(plan, info, ext, force) {
  if (!force || force === 'auto') return plan;
  const dur = (info && info.duration) || (plan && plan.duration) || 0;
  const hasAudio = !!(info && info.acodec);
  if (force === 'live') {
    return { mode: 'live', mime: 'video/mp4', duration: dur, vCopy: false, aCopy: false, forced: true };
  }
  if (force === 'direct') {
    return { mode: 'direct', mime: MIME[ext] || 'video/mp4', duration: dur, vCopy: true, aCopy: true, aacBsf: false, forced: true };
  }
  if (force === 'copy') {
    // 只有 h264 能无损 copy，其它编码只能退回转码
    if (!info || info.vcodec !== 'h264') return forcePlan(plan, info, ext, 'transcode');
    return {
      mode: 'mse-copy',
      mime: `video/mp4; codecs="${avc1(info)}${hasAudio ? ',mp4a.40.2' : ''}"`,
      duration: dur, vCopy: true, aCopy: false, aacBsf: false, forced: true,
      reason: '已手动指定转封装播放',
    };
  }
  // transcode
  const level = mseLevel(info);
  return {
    mode: 'mse-transcode',
    mime: `video/mp4; codecs="avc1.6400${hex2({ '3.1': 31, '4.0': 40, '4.2': 42, '5.1': 51 }[level])},mp4a.40.2"`,
    duration: dur, vCopy: false, aCopy: false, aacBsf: false, level, forced: true,
    reason: '已手动指定实时转码',
  };
}

/* ---------------- ffmpeg 参数 ---------------- */
function outputCodecArgs(plan) {
  const args = [];
  args.push(...videoEncodeArgs(plan));
  if (plan.aCopy) args.push('-c:a', 'copy');
  else args.push('-c:a', 'aac', '-b:a', '160k', '-ac', '2');
  if (plan.aacBsf) args.push('-bsf:a', 'aac_adtstoasc');
  return args;
}

function ffmpegArgs(src, plan, extra) {
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', ...hwDecodeArgs(), '-fflags', '+genpts', '-i', src];
  args.push(...outputCodecArgs(plan));
  args.push('-sn', '-dn', '-map', '0:v:0', '-map', '0:a:0?');
  return args.concat(extra);
}

/** 按时间点分段转封装：输出是一个自包含的 fMP4（init + 若干 fragment），时间轴从 0 开始 */
function segmentArgs(src, plan, start, dur, forceSw) {
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
  if (!forceSw) args.push(...hwDecodeArgs());
  if (start > 0.05) args.push('-ss', String(Math.max(0, start - 0.2).toFixed(3)));
  args.push('-i', src);
  args.push('-t', String(Math.max(1, dur)));
  if (forceSw) {
    const prof = profileOf();
    args.push('-c:v', 'libx264', ...prof.x264, '-pix_fmt', 'yuv420p', '-profile:v', 'high', '-level:v', plan.level || '4.0');
    args.push('-c:a', 'aac', '-b:a', '160k', '-ac', '2');
  } else {
    args.push(...outputCodecArgs(plan));
  }
  args.push('-sn', '-dn', '-map', '0:v:0', '-map', '0:a:0?');
  args.push('-movflags', 'empty_moov+frag_keyframe+default_base_moof');
  args.push('-f', 'mp4', 'pipe:1');
  return args;
}

/** 实时转封装推流（MSE 不可用时的兜底，无总时长、不可拖动） */
function pipeStream(req, res, src, plan) {
  if (!TOOLS.ffmpeg) {
    res.writeHead(501, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('缺少 ffmpeg，无法播放该格式');
    return;
  }
  const extra = ['-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', 'pipe:1'];
  const args = ffmpegArgs(src, plan, extra);
  const child = spawn(TOOLS.ffmpeg, args, { windowsHide: true });
  res.writeHead(200, {
    'Content-Type': 'video/mp4',
    'Cache-Control': 'no-store',
    'Accept-Ranges': 'none',
  });
  child.stdout.pipe(res);
  let errBuf = '';
  child.stderr.on('data', (d) => { errBuf += d.toString(); });
  child.on('close', (code) => {
    if (code !== 0) console.warn('[media] ffmpeg pipe exit', code, errBuf.slice(0, 200));
    try { res.end(); } catch (_) {}
  });
  child.on('error', () => { try { res.destroy(); } catch (_) {} });
  const kill = () => { try { child.kill('SIGKILL'); } catch (_) {} };
  req.on('aborted', kill);
  res.on('close', kill);
}

/** 丢掉 ftyp/moov（除第一段外的后续分段不需要重复 init） */
function initStripper() {
  let buf = Buffer.alloc(0);
  let started = false;
  return new Transform({
    transform(chunk, enc, cb) {
      if (started) return cb(null, chunk);
      buf = Buffer.concat([buf, chunk]);
      let off = 0;
      while (buf.length - off >= 8) {
        let size = buf.readUInt32BE(off);
        const type = buf.toString('latin1', off + 4, off + 8);
        let header = 8;
        if (size === 1) {
          if (buf.length - off < 16) break;
          const hi = buf.readUInt32BE(off + 8);
          const lo = buf.readUInt32BE(off + 12);
          size = hi * 4294967296 + lo;
          header = 16;
        } else if (size === 0) {
          size = buf.length - off;
        }
        if (size < header) { // 异常，原样放行
          started = true;
          return cb(null, buf.subarray(off));
        }
        if (buf.length - off < size) break; // 等更多数据
        if (type !== 'ftyp' && type !== 'moov' && type !== 'free') {
          started = true;
          return cb(null, buf.subarray(off));
        }
        off += size;
      }
      buf = buf.subarray(off);
      cb();
    },
    flush(cb) { if (!started && buf.length) this.push(buf); cb(); },
  });
}

/**
 * 输出一个时间分段
 * @param {number} start 起始秒
 * @param {number} dur   时长秒
 * @param {boolean} withInit 是否包含 init（第一段必须包含）
 */
function streamSegment(req, res, src, plan, start, dur, withInit) {
  if (!TOOLS.ffmpeg) {
    res.writeHead(501, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('缺少 ffmpeg');
    return;
  }
  let headersSent = false;
  let killed = false;
  let current = null;
  let triedSw = false;

  const sendHead = () => {
    if (headersSent) return;
    headersSent = true;
    res.writeHead(200, {
      'Content-Type': 'video/mp4',
      'Cache-Control': 'no-store',
      'X-Seg-Start': String(start),
      'X-Seg-Dur': String(dur),
    });
  };

  const run = (forceSw) => {
    const child = spawn(TOOLS.ffmpeg, segmentArgs(src, plan, start, dur, forceSw), { windowsHide: true });
    current = child;
    const kill = () => { killed = true; try { child.kill('SIGKILL'); } catch (_) {} };
    let errBuf = '';
    let bytes = 0;
    child.stderr.on('data', (d) => { errBuf += d.toString(); });
    const out = withInit ? child.stdout : child.stdout.pipe(initStripper());
    out.on('data', (chunk) => { bytes += chunk.length; sendHead(); });
    out.pipe(res, { end: false });
    child.on('error', () => { if (!killed) { try { res.destroy(); } catch (_) {} } });
    child.on('close', (code) => {
      if (killed) return;
      // 硬件编码器个别参数不被接受时，自动退回软件编码，避免用户看到「分段生成失败」
      if (code !== 0 && bytes === 0 && !triedSw && !plan.vCopy && hwSummary().encoder) {
        triedSw = true;
        console.warn('[media] 硬件编码失败，退回软件编码：', errBuf.slice(0, 160));
        run(true);
        return;
      }
      if (code !== 0) console.warn('[media] segment exit', code, errBuf.slice(0, 200));
      if (!headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('分段生成失败');
        return;
      }
      try { res.end(); } catch (_) {}
    });
  };

  req.on('aborted', () => { killed = true; try { current && current.kill('SIGKILL'); } catch (_) {} });
  res.on('close', () => { killed = true; try { current && current.kill('SIGKILL'); } catch (_) {} });
  run(false);
}

/** 实测当前解码/性能设置下的转码速度（给设置页的「测速」用） */
async function bench(src, seconds, plan) {
  const dur = Math.min(30, Math.max(3, Number(seconds) || 8));
  // 测速样本也放存档的 tmp 里，跟其它临时文件一起走，不落 C 盘 Temp
  let outDir = DIRS.tmp;
  try { fs.mkdirSync(outDir, { recursive: true }); }
  catch (_) { outDir = require('os').tmpdir(); }
  const outFile = path.join(outDir, `yq-bench-${process.pid}-${Date.now()}.mp4`);
  const attempt = async (forceSw) => {
    const args = segmentArgs(src, plan, 30, dur, forceSw);
    args[args.length - 1] = outFile;
    const t0 = Date.now();
    const r = await runFfmpeg(args, 120000);
    return { ms: Date.now() - t0, r };
  };
  let a = await attempt(false);
  let usedSw = false;
  // 硬件编码器偶发不受支持（例如 10bit 源、level 不被接受）时，自动用软件编码再测一次
  if (!a.r.ok && hwSummary().encoder) {
    usedSw = true;
    try { fs.unlinkSync(outFile); } catch (e) {}
    a = await attempt(true);
  }
  let size = 0;
  try { size = fs.statSync(outFile).size; } catch (e) {}
  try { fs.unlinkSync(outFile); } catch (e) {}
  const ms = a.ms;
  return {
    ms,
    size,
    seconds: dur,
    speed: ms > 0 ? Math.round((dur * 1000 / ms) * 10) / 10 : 0,
    encoder: usedSw ? 'libx264' : (hwSummary().encoder || 'libx264'),
    profile: OPTIONS.perfMode,
    decode: OPTIONS.decode,
    ok: a.r.ok,
    error: a.r.ok ? '' : String(a.r.err || '').split(/\r?\n/).slice(-3).join(' '),
  };
}

/** Range 输出本地文件（原生可播放 / 已缓存的 mp4） */
function serveRange(req, res, filePath, mime) {
  let stat;
  try { stat = fs.statSync(filePath); } catch (e) {
    res.writeHead(404); res.end('not found'); return;
  }
  const total = stat.size;
  const range = req.headers.range;
  const headers = {
    'Content-Type': mime || 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-cache',
    'Last-Modified': stat.mtime.toUTCString(),
  };
  if (!range) {
    res.writeHead(200, { ...headers, 'Content-Length': total });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(filePath).pipe(res);
    return;
  }
  const m = /bytes=(\d*)-(\d*)/.exec(range);
  let start = m && m[1] ? parseInt(m[1], 10) : 0;
  let end = m && m[2] ? parseInt(m[2], 10) : total - 1;
  if (Number.isNaN(start) || start < 0) start = 0;
  if (Number.isNaN(end) || end >= total) end = total - 1;
  if (start > end) {
    res.writeHead(416, { 'Content-Range': `bytes */${total}` });
    return res.end();
  }
  res.writeHead(206, {
    ...headers,
    'Content-Range': `bytes ${start}-${end}/${total}`,
    'Content-Length': end - start + 1,
  });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(filePath, { start, end }).pipe(res);
}

/** 转封装/转码成可自由拖动的 mp4 缓存 */
function buildCache(src, dst, plan) {
  return new Promise((resolve, reject) => {
    if (!TOOLS.ffmpeg) return reject(new Error('缺少 ffmpeg'));
    const tmp = dst.replace(/\.mp4$/, '.part.mp4');
    const extra = ['-movflags', '+faststart', '-f', 'mp4', '-y', tmp];
    const args = ffmpegArgs(src, plan, extra);
    const child = spawn(TOOLS.ffmpeg, args, { windowsHide: true });
    let errBuf = '';
    child.stderr.on('data', (d) => { errBuf += d.toString(); });
    child.on('error', reject);
    child.on('close', async (code) => {
      if (code !== 0) {
        try { await fsp.unlink(tmp); } catch (_) {}
        return reject(new Error('转封装失败: ' + errBuf.slice(0, 300)));
      }
      try {
        await fsp.rename(tmp, dst);
        resolve({ ok: true, size: (await fsp.stat(dst)).size });
      } catch (e) { reject(e); }
    });
  });
}

function grabFrame(src, dst, atSeconds) {
  return new Promise((resolve) => {
    if (!TOOLS.ffmpeg) return resolve(false);
    const args = [
      '-hide_banner', '-loglevel', 'error',
      '-ss', String(atSeconds), '-i', src,
      '-frames:v', '1', '-vf', 'scale=720:-2', '-y', dst,
    ];
    const child = spawn(TOOLS.ffmpeg, args, { windowsHide: true });
    const timer = setTimeout(() => { try { child.kill(); } catch (_) {} }, 20000);
    child.on('error', () => { clearTimeout(timer); resolve(false); });
    child.on('close', () => {
      clearTimeout(timer);
      resolve(fs.existsSync(dst) && fs.statSync(dst).size > 512);
    });
  });
}

module.exports = {
  TOOLS, MIME, NATIVE_EXT, probe, playPlan, forcePlan, pipeStream, streamSegment, serveRange,
  buildCache, grabFrame, probeHw, setOptions, options, bench,
};

// 启动后后台探测一次硬件编解码能力（约 1 秒），失败自动退回软件编码
setTimeout(() => { probeHw().catch(() => {}); }, 800);
