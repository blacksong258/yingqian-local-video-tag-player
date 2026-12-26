/* util.js — 通用工具与图标 */
window.Util = (function () {
  const ICONS = {
    play: '<path d="M8 5.5v13l11-6.5z" fill="currentColor" stroke="none"/>',
    pause: '<path d="M9 5v14M15 5v14"/>',
    rewind: '<path d="M11 6.5 4.5 12 11 17.5z" fill="currentColor" stroke="none"/><path d="M20 6.5 13.5 12 20 17.5z" fill="currentColor" stroke="none"/>',
    forward: '<path d="M13 6.5 19.5 12 13 17.5z" fill="currentColor" stroke="none"/><path d="M4 6.5 10.5 12 4 17.5z" fill="currentColor" stroke="none"/>',
    playlist: '<path d="M4 7h11M4 12h11M4 17h7"/><path d="M18.5 9.5v9l5-4.5z" fill="currentColor" stroke="none"/>',
    folder: '<path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h3.2a2 2 0 0 1 1.6.8l.9 1.2h7.3A2.5 2.5 0 0 1 21 9.5v8A2.5 2.5 0 0 1 18.5 20h-13A2.5 2.5 0 0 1 3 17.5z"/>',
    tag: '<path d="M20.6 13.4 12.9 21a2 2 0 0 1-2.8 0l-7-7A2 2 0 0 1 2.5 12.6V5a2 2 0 0 1 2-2h7.6a2 2 0 0 1 1.4.6l7 7a2 2 0 0 1 .1 2.8z"/><circle cx="7.5" cy="7.5" r="1.4"/>',
    globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.7 3.8 5.8 3.8 9S14.5 18.3 12 21c-2.5-2.7-3.8-5.8-3.8-9S9.5 5.7 12 3z"/>',
    gear: '<circle cx="12" cy="12" r="3.2"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-2.9 1.2 2 2 0 1 1-4 0 1.7 1.7 0 0 0-2.9-1.2l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1A1.7 1.7 0 0 0 3 15a2 2 0 1 1 0-4 1.7 1.7 0 0 0 1.4-2.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1A1.7 1.7 0 0 0 10 4a2 2 0 1 1 4 0 1.7 1.7 0 0 0 2.9 1.4l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1A1.7 1.7 0 0 0 21 11a2 2 0 1 1 0 4z"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
    sort: '<path d="M7 4v16M4 17l3 3 3-3M17 20V4M14 7l3-3 3 3"/>',
    grid: '<rect x="3" y="3" width="7.5" height="7.5" rx="1.5"/><rect x="13.5" y="3" width="7.5" height="7.5" rx="1.5"/><rect x="3" y="13.5" width="7.5" height="7.5" rx="1.5"/><rect x="13.5" y="13.5" width="7.5" height="7.5" rx="1.5"/>',
    list: '<path d="M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01"/>',
    check: '<path d="m4 12.5 5 5L20 6.5"/>',
    x: '<path d="M6 6l12 12M18 6 6 18"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    trash: '<path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13M10 11v6M14 11v6"/>',
    edit: '<path d="M4 20h4l10-10a2.8 2.8 0 0 0-4-4L4 16z"/>',
    more: '<circle cx="5" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.4" fill="currentColor" stroke="none"/>',
    arrowLeft: '<path d="M19 12H5M11 6l-6 6 6 6"/>',
    arrowRight: '<path d="M5 12h14M13 6l6 6-6 6"/>',
    arrowUp: '<path d="M12 19V5M6 11l6-6 6 6"/>',
    arrowDown: '<path d="M12 5v14M6 13l6 6 6-6"/>',
    star: '<path d="m12 3.5 2.6 5.4 5.9.8-4.3 4.1 1 5.9-5.2-2.9-5.2 2.9 1-5.9L3.5 9.7l5.9-.8z"/>',
    film: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M3 9h18M3 15h18M8 4v16M16 4v16"/>',
    refresh: '<path d="M20 11a8 8 0 1 0-2.4 6.3"/><path d="M20 4v7h-7"/>',
    external: '<path d="M14 4h6v6M20 4l-8 8M18 14v4.5A2.5 2.5 0 0 1 15.5 21h-9A2.5 2.5 0 0 1 4 18.5v-9A2.5 2.5 0 0 1 6.5 7H11"/>',
    move: '<path d="M12 3v18M3 12h18M12 3 9 6M12 3l3 3M12 21l-3-3M12 21l3-3M3 12l3-3M3 12l3 3M21 12l-3-3M21 12l-3 3"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.6v.01"/>',
    sparkles: '<path d="M12 3.5 13.6 8 18 9.6 13.6 11.2 12 15.7 10.4 11.2 6 9.6 10.4 8zM18.5 15.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z"/>',
    image: '<rect x="3" y="4.5" width="18" height="15" rx="2.5"/><circle cx="8.5" cy="10" r="1.6"/><path d="m4 18 5-5 4 4 3-3 4 4"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7.5V12l3 2"/>',
    database: '<ellipse cx="12" cy="6" rx="8" ry="3"/><path d="M4 6v6c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6"/>',
    drive: '<rect x="3" y="5" width="18" height="6" rx="2"/><rect x="3" y="13" width="18" height="6" rx="2"/><path d="M7 8h.01M7 16h.01"/>',
    eye: '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/>',
    eyeOff: '<path d="M3 3l18 18M10.6 6.1A9.7 9.7 0 0 1 12 6c6 0 9.5 6 9.5 6a17 17 0 0 1-2.4 3.2M6.2 7.7A16.5 16.5 0 0 0 2.5 12S6 18 12 18a9.6 9.6 0 0 0 3.5-.65"/><path d="M9.9 10a3 3 0 0 0 4.2 4.2"/>',
    drag: '<circle cx="9" cy="6" r="1.3" fill="currentColor" stroke="none"/><circle cx="15" cy="6" r="1.3" fill="currentColor" stroke="none"/><circle cx="9" cy="12" r="1.3" fill="currentColor" stroke="none"/><circle cx="15" cy="12" r="1.3" fill="currentColor" stroke="none"/><circle cx="9" cy="18" r="1.3" fill="currentColor" stroke="none"/><circle cx="15" cy="18" r="1.3" fill="currentColor" stroke="none"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
    moon: '<path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5z"/>',
    link: '<path d="M10 13a5 5 0 0 0 7 0l2-2a5 5 0 0 0-7-7l-1 1"/><path d="M14 11a5 5 0 0 0-7 0l-2 2a5 5 0 0 0 7 7l1-1"/>',
    save: '<path d="M5 3h11l3 3v15H5z"/><path d="M8 3v6h7V3M8 21v-7h8v7"/>',
    expand: '<path d="M9 4H4v5M15 4h5v5M15 20h5v-5M9 20H4v-5"/>',
    shrink: '<path d="M4 9h5V4M20 9h-5V4M20 15h-5v5M4 15h5v5"/>',
    volume: '<path d="M4 9.5h3.5L12 5.5v13L7.5 14.5H4z"/><path d="M15.5 9a4.2 4.2 0 0 1 0 6M18.5 6.5a8 8 0 0 1 0 11"/>',
    volumeOff: '<path d="M4 9.5h3.5L12 5.5v13L7.5 14.5H4z"/><path d="M16 9.5l5 5M21 9.5l-5 5"/>',
    calendar: '<rect x="3" y="5" width="18" height="16" rx="2.5"/><path d="M3 10h18M8 3v4M16 3v4"/>',
  };

  function esc(s) {
    return String(s === undefined || s === null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function icon(name, size) {
    const body = ICONS[name] || ICONS.info;
    return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"${size ? ` style="width:${size}px;height:${size}px"` : ''}>${body}</svg>`;
  }

  function baseName(fileName) {
    return String(fileName || '').replace(/\.[^.]+$/, '');
  }

  function fmtBytes(n) {
    const v = Number(n) || 0;
    if (v <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(Math.floor(Math.log(v) / Math.log(1024)), units.length - 1);
    return (v / Math.pow(1024, i)).toFixed(i === 0 ? 0 : v / Math.pow(1024, i) >= 100 ? 0 : 1) + ' ' + units[i];
  }

  function fmtDuration(sec) {
    const s = Math.round(Number(sec) || 0);
    if (!s) return '';
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const ss = s % 60;
    if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
    return `${m}:${String(ss).padStart(2, '0')}`;
  }

  function fmtDate(ts) {
    if (!ts) return '—';
    const d = new Date(Number(ts));
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function relTime(ts) {
    if (!ts) return '';
    const diff = Date.now() - Number(ts);
    if (diff < 60e3) return '刚刚';
    if (diff < 3600e3) return Math.floor(diff / 60e3) + ' 分钟前';
    if (diff < 86400e3) return Math.floor(diff / 3600e3) + ' 小时前';
    if (diff < 30 * 86400e3) return Math.floor(diff / 86400e3) + ' 天前';
    return fmtDate(ts).slice(0, 10);
  }

  function colorFor(name) {
    let h = 0;
    const s = String(name || '');
    for (let i = 0; i < s.length; i += 1) h = (h * 31 + s.charCodeAt(i)) % 360;
    return `hsl(${h} 62% 56%)`;
  }

  function debounce(fn, ms) {
    let t;
    return function (...args) {
      clearTimeout(t);
      t = setTimeout(() => fn.apply(this, args), ms);
    };
  }

  function clamp(n, min, max) { return Math.min(Math.max(n, min), max); }

  /** 从文件名里认出番号（与服务端 app/lib/code.js 保持一致的精简版） */
  const NOISE_PREFIX = new Set(('CD CD1 CD2 DVD HD FHD UHD SD MP4 MKV AVI WMV X264 X265 H264 H265 HEVC AAC AC3 '
    + 'DTS WEB RIP PART DISC VOL 4K 8K 1080 720 2160 CHS CHT GB UNCENSORED SUB SUBS').split(' '));
  function guessCode(fileName) {
    let s = String(fileName || '');
    s = s.replace(/\.[a-z0-9]{2,5}$/i, '');
    s = s.replace(/^\s*\[[^\]]*\]\s*/g, ' ').replace(/^\s*【[^】]*】\s*/g, ' ');
    s = s.replace(/[a-z0-9.-]+\.(com|cc|net|org|xyz|me|tv|vip|top|cf|pw|la|in|ws)@/gi, ' ');
    s = s.replace(/www\.[a-z0-9.-]+/gi, ' ');
    s = s.replace(/_+/g, ' ');
    s = s.replace(/\s*-\s*(C|UC|UNCENSORED|LEAK|LEAKED|HD|FHD|4K|CHS|CHT)\s*$/i, '');
    const fc2 = /fc2[\s_-]*(?:ppv)?[\s_-]*(\d{5,8})/i.exec(s);
    if (fc2) return `FC2-PPV-${fc2[1]}`;
    const re = /([A-Za-z]{2,6})[\s_-](\d{2,5})(?!\d)/g;
    let m;
    const cands = [];
    while ((m = re.exec(s))) {
      const p = m[1].toUpperCase();
      if (NOISE_PREFIX.has(p)) continue;
      cands.push({ code: `${p}-${m[2].length === 2 ? '0' + m[2] : m[2]}`, idx: m.index });
    }
    if (!cands.length) {
      const t = /(?:^|[^A-Za-z0-9])([A-Za-z]{2,6})(\d{3,5})(?!\d)/.exec(s);
      if (t && !NOISE_PREFIX.has(t[1].toUpperCase())) {
        return `${t[1].toUpperCase()}-${t[2]}`;
      }
      const q = /(?:^|[^\d])(\d{6})[\s_-](\d{3})(?!\d)/.exec(s);
      if (q) return `${q[1]}-${q[2]}`;
      return '';
    }
    return cands[0].code;
  }

  function copyText(text) {
    try { navigator.clipboard.writeText(text); return true; } catch (e) { return false; }
  }

  return { ICONS, esc, icon, baseName, fmtBytes, fmtDuration, fmtDate, relTime, colorFor, debounce, clamp, copyText, guessCode };
})();
