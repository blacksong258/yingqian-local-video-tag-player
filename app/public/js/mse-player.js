/* mse-player.js — 长视频播放内核
 * TS / MKV / HEVC 这类浏览器不能直接播的格式，由服务端用 ffmpeg 按时间「分段转封装」，
 * 这里用 MediaSource 把这些分段拼起来，于是总时长来自 ffprobe（进度条显示 3 小时 37 分），
 * 拖动进度条时清空缓冲、从新位置重新取分段，从而做到任意跳转。
 *
 * 播放流畅性要点（对齐 PotPlayer 的做法）：
 *  1) 并发预取：同时拉 2 个分段，缓冲目标可配置，避免每段都「用完再取」而卡一下。
 *  2) 无缝拼接：每次追加都用「上一段的结束位置」作为时间轴起点，而不是请求的 start。
 *     服务端 ffmpeg 产出的分段首个视频帧通常比音频晚 0.067s，若直接用 start 当偏移，
 *     段与段之间会出现几十毫秒的空洞，播放到空洞处就会停住（这是之前偶发卡死的真因）。
 *  3) 缓冲上限：缓冲到设定秒数就停手，并定期丢弃已播过的数据，避免长片吃满内存。
 *  4) 卡顿自愈：播放推进停滞时先微调取帧，再不行就从当前位置重新取分段。
 */
window.MsePlayer = (function () {
  const OVERLAP = 0.6;  // 相邻分段的重叠量（秒），用来消除交界处的空洞
  const DEF = {
    segDur: 20,        // 每段秒数
    bufferAhead: 60,   // 预缓冲目标（秒）
    concurrent: 2,     // 同时进行的分段请求数
    keepBehind: 30,    // 已播部分保留（秒）
    firstSeg: 8,       // 跳转后第一段取多长（更快出画面）
  };

  function isSupported(mime) {
    try {
      return !!(window.MediaSource && window.SourceBuffer && MediaSource.isTypeSupported && MediaSource.isTypeSupported(mime));
    } catch (e) { return false; }
  }

  function mount(video, opts) {
    const cfg = {
      segDur: Math.max(6, Number(opts.segDur) || DEF.segDur),
      bufferAhead: Math.max(20, Number(opts.bufferAhead) || DEF.bufferAhead),
      concurrent: Math.min(3, Math.max(1, Number(opts.concurrent) || DEF.concurrent)),
      keepBehind: DEF.keepBehind,
      firstSeg: DEF.firstSeg,
    };
    const ms = new MediaSource();
    const objUrl = URL.createObjectURL(ms);
    const segUrl = opts.segUrl;
    const total = Math.max(0, Number(opts.duration) || 0);

    let sb = null;
    let destroyed = false;
    let failed = false;
    let opened = false;
    let openTimer = null;
    let tickTimer = null;

    let initDone = false;
    let chainEnd = -1;        // 媒体时间轴上已经追加到的位置
    let leadOffset = null;    // 每段首帧相对时间轴起点的偏移（用于无缝拼接）
    let plannedStart = 0;     // 下一个要请求的内容起点
    let queue = [];           // 已下载、待追加 [{ start, dur, buf }]
    let inflight = [];        // 在途请求的 AbortController
    let token = 0;            // 每次跳转自增，用来丢弃过期响应
    let appending = false;
    let drainLock = null;     // 追加循环的互斥锁：持有期间代表「正在往 SourceBuffer 写」
    let seekingNow = false;
    let pendingTarget = -1;

    let wantSeek = null;
    let pumping = false;
    let quickNext = false;
    let lastReq = -1;
    let seekTimer = null;

    let stallFrom = 0;
    let stallSince = 0;
    let healTries = 0;
    let retryAfter = 0;
    let tickCount = 0;
    let lastRoom = null;
    let lastHead = -1;

    const dbg = (...a) => { if (window.__MSE_DEBUG === true) console.info('[mse]', ...a); };

    function fail(msg) {
      dbg('fail', msg);
      if (failed || destroyed) return;
      failed = true;
      stopAll();
      if (openTimer) { clearTimeout(openTimer); openTimer = null; }
      if (opts.onError) opts.onError(msg);
    }

    function stopAll() {
      if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
      if (seekTimer) { clearTimeout(seekTimer); seekTimer = null; }
      inflight.forEach((c) => { try { c.abort(); } catch (e) {} });
      inflight = [];
      queue = [];
    }

    function waitIdle() {
      return new Promise((resolve) => {
        if (!sb || !sb.updating) return resolve();
        const h = () => { sb.removeEventListener('updateend', h); resolve(); };
        sb.addEventListener('updateend', h);
        setTimeout(() => { try { sb.removeEventListener('updateend', h); resolve(); } catch (e) { resolve(); } }, 2000);
      });
    }

    function ranges() {
      const out = [];
      if (!sb || !sb.buffered) return out;
      const b = sb.buffered;
      for (let i = 0; i < b.length; i++) out.push([b.start(i), b.end(i)]);
      return out;
    }

    function rangeAt(t) {
      const b = sb && sb.buffered;
      if (!b) return null;
      for (let i = 0; i < b.length; i++) {
        if (t >= b.start(i) - 0.15 && t < b.end(i) - 0.1) return { start: b.start(i), end: b.end(i) };
      }
      return null;
    }

    function bufferedEnd() {
      const b = sb && sb.buffered;
      if (!b || !b.length) return -1;
      return b.end(b.length - 1);
    }

    function aheadOf(t) {
      const r = rangeAt(t);
      if (r) return r.end - t;
      const b = sb && sb.buffered;
      if (!b) return 0;
      for (let i = 0; i < b.length; i++) if (b.start(i) > t) return 0;
      return 0;
    }

    /* ---------------- 下载 ---------------- */
    function request(start, dur, tk) {
      // tk：这次请求属于哪一代时间轴。回来时代次变了就整段作废，
      // 绝不能把「上一个跳转目标」的画面写进新时间轴。
      if (tk == null) tk = token;
      const ctl = new AbortController();
      inflight.push(ctl);
      const t0 = performance.now();
      // 兜底超时：ffmpeg 万一起不来，也不能让 pumpSeek 的队列永久堵在这里
      const kill = setTimeout(() => { try { ctl.abort(); } catch (e) {} }, 30000);
      const url = `${segUrl}${segUrl.indexOf('?') >= 0 ? '&' : '?'}start=${start.toFixed(2)}&dur=${dur}&init=${initDone ? 0 : 1}`;
      return fetch(url, { signal: ctl.signal, cache: 'no-store' })
        .then((res) => {
          if (!res.ok) throw new Error('分段请求失败（HTTP ' + res.status + '）');
          return res.arrayBuffer();
        })
        .then((buf) => {
          if (destroyed || tk !== token) return null;
          if (!buf || !buf.byteLength) throw new Error('分段内容为空');
          initDone = true;
          dbg('seg ok', start, dur, Math.round(performance.now() - t0) + 'ms');
          queue.push({ start, dur, buf, tk });
          queue.sort((a, b) => a.start - b.start);
          drain().catch(() => {});
          return buf;
        })
        .catch((e) => {
          if (e.name === 'AbortError' || destroyed || tk !== token) return null;
          dbg('seg fail', start, e.message);
          // 失败不致命：把请求位置退回去，隔一会儿再试，避免狂刷 ffmpeg
          if (tk === token && plannedStart > start + 0.01) plannedStart = start;
          retryAfter = Date.now() + 900;
          throw e;
        })
        .finally(() => {
          clearTimeout(kill);
          inflight = inflight.filter((c) => c !== ctl);
          schedulePump();
        });
    }

    /** 按缓冲缺口补齐分段请求 */
    function pump() {
      if (destroyed || failed || !sb || !opened) return;
      if (appending || seekingNow) return;
      const head = video.currentTime || 0;
      const ahead = aheadOf(head);
      const bufferedTo = bufferedEnd();
      // 缓冲已经够长，或者最后一个请求已经追到片尾，就停手
      const room = cfg.bufferAhead - Math.max(ahead, bufferedTo - head);
      lastRoom = room; lastHead = head;
      if (room <= 1) return;
      if (total && plannedStart >= total - 0.25) return;
      if (Date.now() < retryAfter) return;
      const tk = token;
      while (inflight.length < cfg.concurrent) {
        if (tk !== token) break;
        if (total && plannedStart >= total - 0.25) break;
        const dur = quickNext ? Math.min(cfg.segDur, cfg.firstSeg) : cfg.segDur;
        quickNext = false;
        const start = plannedStart;
        plannedStart = total ? Math.min(total, start + dur - OVERLAP) : start + dur - OVERLAP;
        request(start, dur, tk).catch(() => {});
      }
    }

    function schedulePump() {
      // 微任务之后再排，避免在 append 回调里同步递归
      setTimeout(() => { try { pump(); } catch (e) {} }, 0);
    }

    /* ---------------- 追加 ---------------- */
    async function appendOne(item) {
      // 记住这一段的「代次」：跳转会让 token 自增，旧代次的段一律作废。
      const tk = token;
      await waitIdle();
      if (destroyed || failed || !sb) return false;
      // 关键：等 waitIdle 的这段时间里可能已经发生了跳转。旧段若还继续 append，
      // 除了把过期的画面写进新时间轴，更致命的是会把 chainEnd 冲到旧位置，
      // 导致新队列里的段永远等不到衔接点（表现为「有数据却一直不动」）。
      if (tk !== token) return false;
      // 关键：以「上一段结束」为时间轴起点，再减去首帧相对偏移（leadOffset）。
      // ffmpeg 产出的分段里，第一个视频帧通常比音频晚 ~0.067s；不补偿的话每段之间会留一条小缝，
      // 播放到缝隙处解码器会停下来等数据，表现就是「偶尔卡一下」。
      const contiguous = chainEnd >= 0 && Math.abs(chainEnd - item.start) < Math.max(4, item.dur);
      // 每段的首帧都会比请求时间晚几十毫秒，靠补偿猜不准（每个关键帧间隔都在变），
      // 干脆让相邻段重叠 OVERLAP 秒，缓冲区间就会合并成一段，交界处不再有空洞。
      const off = contiguous ? Math.max(0, chainEnd - OVERLAP) : item.start;
      try {
        sb.timestampOffset = off;
      } catch (e) {}
      try {
        sb.appendBuffer(item.buf);
      } catch (e) {
        if (String(e.name) === 'QuotaExceededError') {
          try { sb.remove(0, Math.max(0, (video.currentTime || 0) - 5)); } catch (_) {}
          await waitIdle();
          sb.appendBuffer(item.buf);
        } else {
          dbg('append throw', e.message);
          return false;
        }
      }
      await new Promise((resolve, reject) => {
        const done = () => { cleanup(); resolve(); };
        const onErr = () => { cleanup(); reject(new Error('浏览器拒绝解码该分段')); };
        const cleanup = () => {
          sb.removeEventListener('updateend', done);
          sb.removeEventListener('error', onErr);
        };
        sb.addEventListener('updateend', done);
        sb.addEventListener('error', onErr);
      }).catch((e) => { dbg('append err', e.message); });

      // 追加过程中又发生了跳转：这段数据已经写进去了，但时间轴归新代次说了算
      if (tk !== token) return false;

      // 学习「本段首帧相对时间轴起点的偏移」：新段不会正好从 off 开始，通常晚几十毫秒。
      // 之后每段都按它反向补偿，段与段就能严丝合缝地接上，不会在交界处卡一下。
      const rs = ranges();
      const last = rs.length ? rs[rs.length - 1] : null;
      if (last) leadOffset = Math.max(0, last[0] - off);
      const end = bufferedEnd();
      chainEnd = end > off ? end : off + item.dur;
      dbg('append', item.start.toFixed(1), 'off', off.toFixed(1), 'contig', contiguous ? 1 : 0,
        'to', chainEnd.toFixed(1), 'buf', ranges().map(([a, b]) => a.toFixed(1) + '-' + b.toFixed(1)).join(','));
      // 跳转后的第一段：ffmpeg 的首帧可能落在请求时间点之后几十毫秒，
      // 播放头若还停在请求时间点就会「有数据却不动」，这里直接对齐到真实起点。
      if (!contiguous) {
        const b = sb.buffered;
        for (let i = 0; i < b.length; i++) {
          const s0 = b.start(i);
          if (s0 >= off - 0.05 && s0 - off < 1.5) {
            const target = s0 + 0.03;
            if (Math.abs((video.currentTime || 0) - target) > 0.04) {
              try { video.currentTime = target; } catch (e) {}
            }
            lastReq = target;
            break;
          }
        }
      }
      stallFrom = video.currentTime || 0;
      stallSince = 0;
      // 追加完立刻补下一段，别等定时器
      schedulePump();
      return true;
    }

    async function drain() {
      if (destroyed || failed || !sb) return;
      // 串行化：同一时刻只允许一轮追加循环。后来者排在同一条链上真正等它跑完，
      // 绝不能「看见有人在跑就直接 return」——那样 restartAt 会在自己那段还没写进
      // SourceBuffer 时就返回，队列头与 chainEnd 对不上，整条队列就此卡死。
      while (drainLock) { try { await drainLock; } catch (e) {} }
      if (destroyed || failed || !sb || !queue.length) return;
      let release = null;
      drainLock = new Promise((r) => { release = r; });
      const tk = token;
      appending = true;
      try {
        while (queue.length && !destroyed && !failed) {
          // 代次变了（跳转 / 重建内核）：剩下的是旧位置的段，直接丢掉
          if (tk !== token) break;
          const item = queue[0];
          if (item.tk != null && item.tk !== token) { queue.shift(); continue; }
          // 只追加与当前时间轴衔接的段，跳太远的等跳转逻辑处理
          if (chainEnd >= 0 && item.start > chainEnd + Math.max(4, item.dur)) break;
          queue.shift();
          await appendOne(item);
        }
      } finally {
        appending = false;
        drainLock = null;
        if (release) release();
      }
    }

    /* ---------------- 缓冲回收 ---------------- */
    function evict() {
      if (!sb || sb.updating || destroyed || failed) return;
      const t = video.currentTime || 0;
      const from = t - cfg.keepBehind;
      const rs = ranges();
      if (!rs.length) return;
      const [start] = rs[0];
      // 缓冲远超目标时多丢一些，避免长片把内存吃满（内存紧张会直接让解码卡死）
      const over = bufferedEnd() - t > cfg.bufferAhead * 1.6;
      const cut = over ? Math.max(0, t - 5) : from;
      if (cut > start + 1) {
        try { sb.remove(start, cut); } catch (e) {}
      }
    }

    /* ---------------- 跳转 ---------------- */
    async function restartAt(t) {
      if (destroyed || !sb) return;
      const tr = performance.now();
      const myTk = ++token;
      // 一进来就掐断 pump：否则下面两次 await 期间，pump 还会拿着「旧 plannedStart」
      // 去请求上一代的分段，回来又写进新时间轴，播放头就会莫名其妙往回弹。
      seekingNow = true;
      initDone = false;
      quickNext = true;
      queue = [];
      chainEnd = -1;
      inflight.forEach((c) => { try { c.abort(); } catch (e) {} });
      inflight = [];
      const at = Math.max(0, Math.min(t, total ? total - 0.4 : t));
      // 首段自己带 init，必须先落地再让并发请求补后面的
      const d0 = Math.min(cfg.segDur, cfg.firstSeg);
      plannedStart = total ? Math.min(total, at + d0) : at + d0;
      try {
        await waitIdle();
        if (myTk !== token || destroyed) return;   // 期间又来了新跳转，缓冲留给它处理
        // 长按快进时目标会连续变化：已经有更新目标就跳过这次取流，别白白生一次 ffmpeg
        if (wantSeek != null) { dbg('skip restart', at.toFixed(1), '→', Number(wantSeek).toFixed(1)); return; }
        try {
          const b = sb.buffered;
          if (b.length) sb.remove(0, Math.max(total || 0, b.end(b.length - 1) + 1));
        } catch (e) {}
        await waitIdle();
        if (myTk !== token || destroyed) return;
        await request(at, d0, myTk).catch(() => {});
        await drain();
      } finally {
        seekingNow = false;
      }
      pump();
      dbg('restart', at.toFixed(1), Math.round(performance.now() - tr) + 'ms');
    }

    async function pumpSeek() {
      if (pumping || destroyed || failed || !sb) return;
      pumping = true;
      try {
        while (wantSeek != null && !destroyed && !failed) {
          const t = wantSeek;
          wantSeek = null;
          await restartAt(t);
        }
      } finally {
        pumping = false;
        seekingNow = false;   // 兜底：跳转爆发结束时一定要把 pump 放开
        pump();
      }
    }

    function seekTo(t) {
      if (destroyed || failed) return;
      const target = Math.max(0, Math.min(total ? Math.max(0, total - 0.4) : t, t));
      dbg('seekTo', Number(t).toFixed(2), '→', target.toFixed(2), 'cur', (video.currentTime || 0).toFixed(2),
        'pumping', pumping, 'want', wantSeek == null ? -1 : Number(wantSeek).toFixed(2),
        'ranges', ranges().map(([a, b]) => a.toFixed(1) + '-' + b.toFixed(1)).join(','));
      lastReq = target;
      if (rangeAt(target)) {
        if (Math.abs(video.currentTime - target) > 0.08) {
          try { video.currentTime = target; } catch (e) {}
        }
        return;
      }
      wantSeek = target;
      pendingTarget = target;
      try { video.currentTime = target; } catch (e) {}
      pumpSeek();
    }

    /* ---------------- 卡顿自愈 ---------------- */
    function heal() {
      if (destroyed || failed || video.paused || video.ended) { stallSince = 0; return; }
      const t = video.currentTime || 0;
      const now = Date.now();
      if (Math.abs(t - stallFrom) > 0.2) {
        stallFrom = t;
        stallSince = now;
        healTries = 0;
        return;
      }
      if (!stallSince) { stallSince = now; return; }
      // 正在跳转 / 正在取流 / 刚发出跳转目标时，停顿是「等数据」的正常表现，
      // 这时候绝不能拿当前播放头去覆盖用户刚设的目标，只能多给时间。
      const busy = pumping || seekingNow || wantSeek != null || pendingTarget >= 0;
      if (now - stallSince < (busy ? 6000 : 2200)) return;
      healTries += 1;
      dbg('stalled at', t.toFixed(2), 'ready', video.readyState, 'ahead', aheadOf(t).toFixed(2),
        'buf', ranges().map(([a, b]) => a.toFixed(1) + '-' + b.toFixed(1)).join(','), 'want', wantSeek, 'try', healTries);
      if (healTries <= 2 && !busy) {
        // 先试着把播放头往前挪一帧，多数空洞/时钟毛刺这一步就能续上
        try { video.currentTime = t + 0.05; } catch (e) {}
        try { video.play().catch(() => {}); } catch (e) {}
      } else if (healTries <= 4) {
        // 连发起的跳转本身都卡住了：重发那个目标，而不是当前播放头
        wantSeek = pendingTarget >= 0 ? pendingTarget : t;
        pumpSeek();
        try { video.play().catch(() => {}); } catch (e) {}
      } else if (opts.onError) {
        fail('播放长时间没有推进');
        return;
      }
      stallSince = now;
    }

    function tick() {
      if (destroyed || failed || !sb) return;
      if (video.ended) return;
      tickCount += 1;
      if (pendingTarget >= 0 && rangeAt(video.currentTime || 0)) pendingTarget = -1;
      pump();
      evict();
      heal();
    }

    /* ---------------- 启动 ---------------- */
    function onOpen() {
      if (destroyed) return;
      opened = true;
      dbg('sourceopen', opts.mime, total);
      clearTimeout(openTimer);
      if (total) { try { ms.duration = total; } catch (e) {} }
      try {
        sb = ms.addSourceBuffer(opts.mime);
      } catch (e) {
        fail('浏览器不支持该编码：' + opts.mime);
        return;
      }
      try { sb.mode = 'segments'; } catch (e) {}
      sb.addEventListener('error', () => fail('解码出错，可能是不支持的编码'));
      plannedStart = 0;
      quickNext = true;
      const d0 = Math.min(cfg.segDur, cfg.firstSeg);
      plannedStart = d0;
      request(0, d0).catch(() => {});
      tickTimer = setInterval(tick, 500);
    }

    ms.addEventListener('sourceopen', onOpen);

    // 监听器装好之后再挂 blob，避免极少数情况下 sourceopen 抢在监听之前触发
    video.src = objUrl;
    dbg('attach', objUrl.slice(-8), 'connected', video.isConnected);

    let attachTries = 0;
    function reattach() {
      try {
        video.removeAttribute('src');
        video.load();
        video.src = objUrl;
      } catch (e) {}
    }

    openTimer = setTimeout(() => {
      if (destroyed || failed || opened) return;
      // 页面被判定为「隐藏/被遮挡」时，Chromium 会推迟媒体加载，sourceopen 迟迟不触发。
      // 这不是文件问题，不能当成失败，等页面重新可见再重挂。
      if (document.hidden) {
        dbg('hidden-page, defer attach');
        const onVis = () => {
          if (destroyed || opened || failed) return;
          document.removeEventListener('visibilitychange', onVis);
          reattach();
          waitOpenAgain();
        };
        document.addEventListener('visibilitychange', onVis);
        return;
      }
      attachTries += 1;
      if (attachTries <= 1) {
        dbg('reattach once');
        reattach();
        waitOpenAgain();
      } else {
        fail('播放内核未能启动（MediaSource 未就绪）');
      }
    }, 3500);

    function waitOpenAgain() {
      openTimer = setTimeout(() => {
        if (destroyed || failed || opened) return;
        if (document.hidden) { waitOpenAgain(); return; }
        fail('播放内核未能启动（MediaSource 未就绪）');
      }, 3000);
    }

    video.addEventListener('seeking', () => {
      if (destroyed || failed || !sb) return;
      const t = video.currentTime;
      if (rangeAt(t)) { pendingTarget = -1; return; }  // 已缓存，原生拖动即可
      // 跳转还没落地时，浏览器可能先把播放头夹回旧位置并触发 seeking，
      // 这种情况绝不能当成新的跳转目标，否则会「跳过去又弹回来」。
      if (seekingNow || pumping) return;
      if (pendingTarget >= 0 && t < pendingTarget - 0.5) return;
      if (Math.abs(t - lastReq) < 1) return;        // 我们自己发起的跳转，别重复处理
      lastReq = t;
      dbg('seek event', t.toFixed(2), 'lastReq', Number(lastReq).toFixed(2));
      // 拖进度条时会连续触发，稍等一下再真正重取，避免把 ffmpeg 拖垮
      clearTimeout(seekTimer);
      seekTimer = setTimeout(() => {
        if (destroyed || failed) return;
        wantSeek = t;
        pumpSeek();
      }, 110);
    });

    video.addEventListener('waiting', () => {
      if (destroyed || failed) return;
      stallSince = Date.now();
      stallFrom = video.currentTime || 0;
      schedulePump();
    });
    video.addEventListener('timeupdate', () => { if (!destroyed && !failed) evict(); });

    const api = {
      destroy() {
        destroyed = true;
        stopAll();
        if (openTimer) { clearTimeout(openTimer); openTimer = null; }
        try { video.removeAttribute('src'); video.load(); } catch (e) {}
        try { URL.revokeObjectURL(objUrl); } catch (e) {}
      },
      seekTo,
      isBuffered(t) { return !!rangeAt(t); },
      info() {
        return {
          opened, failed, destroyed, tickCount, chainEnd, plannedStart, leadOffset, appending, cfg,
          room: lastRoom, retryAfter, head: lastHead,
          queue: queue.length, inflight: inflight.length,
          ahead: +aheadOf(video.currentTime || 0).toFixed(2),
          ranges: ranges().map(([a, b]) => [+a.toFixed(2), +b.toFixed(2)]),
          ready: video.readyState,
        };
      },
      get failed() { return failed; },
    };
    if (window.__MSE_DEBUG === true) window.__mse = api;
    return api;
  }

  return { mount, isSupported, SEG: DEF.segDur };
})();
