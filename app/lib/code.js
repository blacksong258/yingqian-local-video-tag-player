'use strict';
/**
 * code.js — 从文件名里认出「番号」
 * 处理常见脏写法：站点前缀、方括号、-C/-UC 后缀、1080p/4K 等干扰词。
 * 例：
 *   hhd800.com@XRLE-028-C.mp4      → XRLE-028
 *   [ThZu.Cc]SSIS-001_1080p.mkv    → SSIS-001
 *   FC2-PPV-1234567.mp4            → FC2-PPV-1234567
 *   abc12345.mp4                   → ABC-123
 */

/** 已知厂牌前缀（命中即优先，用于压过 CD1、X264 这类噪声） */
const KNOWN = new Set(`SSIS SSNI SNIS SONE IPX IPZZ IPZ MIDE MIGD MIDV JUL JULIA ABP ABW ABY
ADN ATOM AUKS AVOP ANAV AVSA BONY BOBB CARIB CEAD CHN DASD DASS DDNK DLDSS DOA DVAJ EBOD EKDV ESWM
FSDSS FSD FTN GAN GAS GIGL GIGA HND HBAD HDD HEYZO HNDS HONB HUNTA IESP IENE INU JAV KBI KIDM KMHR
KSBJ MCMA MEYD MIAE MIFD MIKR MIAA MIZD MMKS MMRD MRSS NAAC NATR NHDTA NNPC NSNI OAE OFJE OKSN ONIN
PGD PPPD PRED PRTD PXH REAL REBD RKI RTP SANB SCOP SGKI SHKD SOE SSIS SSKD STARS STAR T28 TAMA TBL
TIKB TPPN TRP TSF TUT UMSO URKK VENU VRTM WAAA WANZ XRW XRLE XSUS XVSR YMDS YMDD YSN ZEX ZMEN ZUKO
DLDSS CEMD CKCU CLOT DPMI DPMX DVDMS EBWH EHM EKDV EMOT ENKI FCDC FERA FSDSS GENE GVG HMN HOMA HND
IBW IDBD IENE IPTD JJPP JUC JUL KAM KNMB KPR LAF LULU MBD MCSR MEKO MIAE MIST MKON MLMM MOGI MOND
MUDR NACR NAZE NEO NIKA NIMA NINE NITR NTR NSFS OKB OMNI ONEZ OPPAI PAN PAND PGD PICO PISS PJD
PPPD PRESTIGE PRST RAE RBB RDT REBDB REBW RION RKI ROYD SANB SBK SDPT SGKI SHN SIV SONE SORA
SUPD SW AVSA TAMM TEMP TMRD TONA TORA TPPN UMD URE VAGU VEC VENU VICD WAAP WEBB WXG YAL YMDD
S2M S2MBD S1 NO1 DASD MIDE MIGD SSIS OKS SNIS ABP SSIS HHH TUNA`.split(/\s+/).filter(Boolean));

const NOISE = new Set(`CD CD1 CD2 CD3 CD4 DVD VCD HD FHD UHD SD MP4 MKV AVI WMV RMVB MOV FLV TS M2TS
X264 X265 H264 H265 H265 HEVC AAC AC3 DTS FLAC WEB WEBRIP WEB-DL RIP BLURAY BDRIP HDRIP DVDRIP
PART PT P1 P2 DISC VOL 4K 8K 2K 1080 720 480 2160 60FPS 30FPS 10BIT 8BIT CHS CHT GB BIG5
HHD800 THZU UNCENSORED U C SUB SUBS CHT CHS`.split(/\s+/).filter(Boolean));

const JUNK_RE = [
  /^\s*\[[^\]]*\]\s*/g,                 // [ThZu.Cc]
  /^\s*【[^】]*】\s*/g,
  /[a-z0-9.-]+\.(com|cc|net|org|xyz|me|tv|vip|top|cf|pw|la|in|ws)@/gi, // hhd800.com@
  /www\.[a-z0-9.-]+/gi,
];

/** 去掉站点/画质/字幕等噪声，只留下主体文字 */
function cleanName(fileName) {
  let s = String(fileName || '');
  s = s.replace(/\.[a-z0-9]{2,5}$/i, '');
  for (const re of JUNK_RE) s = s.replace(re, ' ');
  s = s.replace(/[_]+/g, ' ');
  s = s.replace(/\s*-\s*(C|UC|UNCENSORED|LEAK|LEAKED|HD|FHD|4K|CHS|CHT)\s*$/i, '');
  return s.trim();
}

function pad(n) {
  const s = String(n);
  return s.length === 2 ? '0' + s : s;
}

/**
 * 猜番号
 * @param {string} fileName
 * @returns {string} 形如 XRLE-028，认不出返回 ''
 */
function guessCode(fileName) {
  const s = cleanName(fileName);
  if (!s) return '';

  // FC2 单独处理：FC2-PPV-1234567 / FC2PPV1234567 / fc2-1234567
  const fc2 = /fc2[\s_-]*(?:ppv)?[\s_-]*(\d{5,8})/i.exec(s);
  if (fc2) return `FC2-PPV-${fc2[1]}`;

  const cands = [];
  const push = (prefix, digits, idx) => {
    const p = String(prefix || '').toUpperCase();
    if (!p || NOISE.has(p)) return;
    if (KNOWN.has(p)) cands.push({ code: `${p}-${pad(digits)}`, score: 10, idx });
    else if (p.length >= 2 && p.length <= 6) cands.push({ code: `${p}-${pad(digits)}`, score: 1, idx });
  };

  // 带分隔符：ABC-123 / ABC_123 / ABC 123
  const sepRe = /([A-Za-z]{2,6})[\s_-](\d{2,5})(?!\d)/g;
  let m;
  while ((m = sepRe.exec(s))) push(m[1], m[2], m.index);

  // 无分隔符：abc12345（要求前面不是字母数字）
  if (!cands.length) {
    const tightRe = /(?:^|[^A-Za-z0-9])([A-Za-z]{2,6})(\d{3,5})(?!\d)/g;
    while ((m = tightRe.exec(s))) push(m[1], m[2], m.index);
  }

  // 无码站常见：012345-789 / 123456_001
  if (!cands.length) {
    const q = /(?:^|[^\d])(\d{6})[\s_-](\d{3})(?!\d)/.exec(s);
    if (q) return `${q[1]}-${q[2]}`;
  }

  if (!cands.length) return '';
  cands.sort((a, b) => b.score - a.score || a.idx - b.idx);
  return cands[0].code;
}

/** 判断某个字符串本身是否就是一个番号（用于用户手输/搜索词） */
function looksLikeCode(text) {
  const c = guessCode(text);
  if (!c) return false;
  const norm = String(text).toUpperCase().replace(/[\s_]+/g, '-').replace(/-+/g, '-');
  return norm.includes(c) || norm.replace(/-/g, '') === c.replace(/-/g, '');
}

/** 把番号规范成「字母-数字」写法 */
function normalizeCode(text) {
  const c = guessCode(text);
  return c || String(text || '').toUpperCase().trim();
}

module.exports = { guessCode, looksLikeCode, normalizeCode, cleanName, KNOWN };
