/* mpv-adapter.js — 把 mpv IPC 包装成“像 HTMLVideoElement”的对象
 * 目的：让播放页现有的控制逻辑（播放/暂停/跳转/音量/时长/事件）几乎不用改，
 *       只要把 videoEl() 在 mpv 模式下换成这个适配器即可。
 */
window.MpvVideo = (function () {
  const ACTIVE = () => !!(window.Mpv && window.Mpv.available);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function create() {
    if (!ACTIVE()) return null;
    const bridge = window.Mpv;

    // 适配器状态（mpv 属性通过事件回填到这里）
    const st = {
      currentTime: 0, duration: 0, paused: true,
      volume: 0.5, muted: false, speed: 1, ready: false,
    };
    const ev = {}; // 事件名 -> [fn]
    let unsub = null;
    let unsubResync = null;
    let rectTimer = null;
    let stageEl = null;
    let fsBound = false;
    let fsKick = null;
    let modalObserver = null;
    let hiddenByModal = false;

    function fire(name, data) {
      (ev[name] || []).forEach((fn) => { try { fn(data || {}); } catch (_) {} });
    }
    function on(name, fn) { (ev[name] || (ev[name] = [])).push(fn); }
    function off(name, fn) { ev[name] = (ev[name] || []).filter((f) => f !== fn); }

    // 把 .stage 的屏幕矩形同步给主进程画布（每 250ms + 全屏/滚动时也刷）
    // ★ 必须走 ipc('mpv:rect')，不能用 bridge.cmd —— 那是给 mpv 发命令的通道，
    //   之前误用导致画布从没被定位/显示，画面完全看不见（表现为"无法播放"）。
    // 矩形没变就不发：主进程每收到一次都会 setBounds 挪一次原生窗口，
    // 播放中每秒白挪 4 次会让 mpv 画面跟着重排，表现为偶发卡顿。
    // force=true 用于全屏切换 / 主窗口移动等「必须重新对齐」的场合。
    let lastSent = '';
    function syncRect(force) {
      if (!stageEl || !bridge) return;
      const r = stageEl.getBoundingClientRect();
      if (!r.width || !r.height) return;
      const send = bridge.rect ? bridge.rect : null;
      if (!send) return;
      const key = `${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.width)},${Math.round(r.height)}`;
      if (!force && key === lastSent) return;
      lastSent = key;
      send({ x: r.left, y: r.top, width: r.width, height: r.height }).catch(() => {});
    }
    function startRectSync(stage) {
      stageEl = stage;
      lastSent = '';
      clearInterval(rectTimer);
      syncRect(true);
      rectTimer = setInterval(() => syncRect(false), 250);
      // 进/出全屏时底部控制条会搬进搬出，画面矩形随之变化 —— 多打几次保证画布跟上
      if (!fsBound) {
        fsBound = true;
        fsKick = () => {
          syncRect(true);
          setTimeout(() => syncRect(true), 60);
          setTimeout(() => syncRect(true), 220);
          setTimeout(() => syncRect(true), 520);
        };
        document.addEventListener('fullscreenchange', fsKick);
        document.addEventListener('webkitfullscreenchange', fsKick);
        window.addEventListener('resize', fsKick);
        // 全屏控制条显示 / 自动隐藏会改变画面区高度，页面会发这个事件让画布立即对齐
        window.addEventListener('mpv-rect-sync', fsKick);
      }
    }
    function stopRectSync() {
      clearInterval(rectTimer);
      rectTimer = null;
      stageEl = null;
      stopModalWatch();
      if (bridge && bridge.show) bridge.show(false).catch(() => {});
    }

    /* ---------- 弹窗遮挡：mpv 是原生子窗口，永远浮在网页 DOM 之上 ----------
     * 播放页的「发射 · 详细时间」等 UI.modal 弹窗即使 z-index 再高，也会被画布盖住。
     * 这里监听 modal-root：有弹窗就把画布藏起来，关闭后恢复。视频只是暂时看不见，
     * 声音照常播放，弹窗交互完全正常。 */
    function syncModalCover() {
      if (!bridge || !bridge.show || !stageEl) return;
      const root = document.getElementById('modal-root');
      const hasModal = !!(root && root.querySelector('.overlay'));
      if (hasModal && !hiddenByModal) {
        hiddenByModal = true;
        bridge.show(false).catch(() => {});
      } else if (!hasModal && hiddenByModal) {
        hiddenByModal = false;
        // 恢复前重新对齐一次，避免弹窗期间布局变化导致画面错位
        syncRect(true);
        bridge.show(true).catch(() => {});
      }
    }
    function startModalWatch() {
      stopModalWatch();
      const root = document.getElementById('modal-root');
      if (!root || typeof MutationObserver === 'undefined') return;
      modalObserver = new MutationObserver(syncModalCover);
      modalObserver.observe(root, { childList: true, subtree: true });
      syncModalCover();   // 挂载时如果已经有弹窗开着，立即藏起来
    }
    function stopModalWatch() {
      if (modalObserver) { try { modalObserver.disconnect(); } catch (_) {} modalObserver = null; }
      hiddenByModal = false;
    }

    // 订阅 mpv 属性变化
    function bindEvents() {
      if (unsub) return;
      unsub = bridge.onEvent((p) => {
        if (p.event === 'property') {
          const { name, data } = p;
          if (name === 'time-pos') { st.currentTime = Number(data) || 0; fire('timeupdate', {}); }
          else if (name === 'duration') { st.duration = Number(data) || 0; fire('durationchange', {}); }
          else if (name === 'pause') { st.paused = !!data; fire(st.paused ? 'pause' : 'play', {}); }
          else if (name === 'volume') { st.volume = (Number(data) || 0) / 100; fire('volumechange', {}); }
          else if (name === 'mute') { st.muted = !!data; fire('volumechange', {}); }
          else if (name === 'speed') { st.speed = Number(data) || 1; }
        } else if (p.event === 'end-file' || p.event === 'ended') {
          fire('ended', {});
        } else if (p.event === 'file-loaded') {
          st.ready = true; fire('loadedmetadata', {}); fire('playing', {});
        } else if (p.event === 'exit' || p.event === 'fatal') {
          // 换片 / 关页面时我们自己 quit 掉的退出不算异常，别弹假警报
          if (p.event === 'exit' && p.expected) return;
          fire('error', p);
        }
      });
    }

    const api = {
      _isMpv: true,
      get currentTime() { return st.currentTime; },
      set currentTime(t) { bridge.cmd('seek', [Number(t) || 0, 'absolute']).catch(() => {}); st.currentTime = Number(t) || 0; },
      get duration() { return st.duration; },
      get paused() { return st.paused; },
      get style() { return {}; },
      get src() { return ''; },
      set src(_v) {},
      get volume() { return st.volume; },
      set volume(v) {
        st.volume = Math.max(0, Math.min(1, Number(v) || 0));
        bridge.set('volume', Math.round(st.volume * 100)).catch(() => {});
        fire('volumechange', {});
      },
      get muted() { return st.muted; },
      set muted(m) {
        st.muted = !!m;
        bridge.set('mute', st.muted).catch(() => {});
        fire('volumechange', {});
      },
      // 兼容 HTMLVideoElement 的表面属性：原有 UI 逻辑会读这些，缺了会报错/短路
      get defaultVolume() { return st.volume; },
      set defaultVolume(_v) {},
      get defaultMuted() { return st.muted; },
      set defaultMuted(_v) {},
      get readyState() { return st.ready ? 4 : 0; },
      get networkState() { return st.ready ? 4 : 0; },
      get buffered() { return { length: 0 }; },   // mpv 没有缓冲概念，进度条据此隐藏缓冲条
      get isConnected() { return true; },        // 元素被隐藏但仍“在页面里”

      play() {
        bridge.cmd('set_property', ['pause', false]).catch(() => {});
        st.paused = false; fire('play', {});
        return Promise.resolve();
      },
      pause() {
        bridge.cmd('set_property', ['pause', true]).catch(() => {});
        st.paused = true; fire('pause', {});
      },
      addEventListener(n, fn) { on(n, fn); },
      removeEventListener(n, fn) { off(n, fn); },
      removeAttribute() {},
      load() {},
      getBoundingClientRect() { return stageEl ? stageEl.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 }; },
      setAttribute() {},
      focus() {},

      // mpv 专用
      async mount(stage, file, opts) {
        const LOG = (window.__mpvMountLog = window.__mpvMountLog || []);
        const log = (s) => { LOG.push(s); if (LOG.length > 60) LOG.shift(); };
        log('mount start file=' + file);
        bindEvents();
        // 先把画布定位到视频区并显示出来，再启动 mpv —— 顺序反了会先黑屏一段时间
        startRectSync(stage);
        if (bridge.onResync) {
          // 主窗口被拖动 / 缩放：必须强制重新对齐，不能走「没变就不发」的短路。
          // 换片时 mount 会再进来一次，先退订上一次的，免得重复订阅越积越多。
          if (unsubResync) { try { unsubResync(); } catch (_) {} unsubResync = null; }
          try { unsubResync = bridge.onResync(() => syncRect(true)); } catch (_) {}
        }
        const r0 = stage ? stage.getBoundingClientRect() : null;
        log('before attach rect=' + (r0 ? `${Math.round(r0.left)},${Math.round(r0.top)},${Math.round(r0.width)}x${Math.round(r0.height)}` : 'null'));
        await bridge.attach(r0 ? { x: r0.left, y: r0.top, width: r0.width, height: r0.height } : undefined);
        log('after attach');
        // 立即同步矩形（此时画布仍隐藏，用户看到的是网页里的加载提示）
        syncRect(true);
        // 关键：先加载文件，再设置音量/倍速。idle 态下先 set 属性偶尔会让首批命令丢失，
        // 导致 loadfile 没落地（表现为 mpv 起来了但列表为空、一直黑屏）。
        const normalized = String(file || '').replace(/\\/g, '/');
        log('opening ' + normalized);
        const openRes = await bridge.open(normalized);
        log('open result ' + JSON.stringify(openRes));
        await sleep(120);
        // 确认文件真的加载了；没加载就再发一次（首次命令丢失的兜底）
        let loaded = false;
        for (let i = 0; i < 12; i++) {
          const r = await bridge.get('playlist-count').catch((e) => ({ _err: String(e) }));
          log('check ' + i + ' playlist=' + JSON.stringify(r));
          if (r && r.data >= 1) { loaded = true; break; }
          await sleep(200);
        }
        log('loaded=' + loaded);
        if (!loaded) { log('retry open'); await bridge.open(normalized); }

        const vol = (opts && opts.volume != null) ? opts.volume : 0.5;
        const muted = !!(opts && opts.muted);
        st.volume = vol; st.muted = muted;
        await bridge.set('volume', Math.round(vol * 100));
        await bridge.set('mute', muted);
        if (opts && opts.speed) { await bridge.set('speed', opts.speed); st.speed = opts.speed; }
        // 恢复上次的解码方式（d3d11va / nvenc / no）
        if (opts && opts.hwdec && opts.hwdec !== 'd3d11va') {
          try { await bridge.hwdec(opts.hwdec); } catch (_) {}
        }
        // 恢复画面调节（PotPlayer 风格），0 即默认
        if (opts && opts.videoAdjust) await this.setVideoAdjust(opts.videoAdjust);
        await bridge.cmd('set_property', ['pause', false]).catch(() => {});
        st.paused = false;
        // 文件已加载、音量/倍速/画面都设好了，这时才把画布显示出来（先摆正位置再显示）
        syncRect(true);
        if (bridge.show) { try { await bridge.show(true); } catch (_) {} }
        log('canvas shown');
        startModalWatch();
      },
      async setRate(rate) { await bridge.set('speed', rate); st.speed = rate; fire('ratechange', {}); },
      /** setRate 的同步别名：HTMLVideoElement 没有这个方法，留着兼容旧调用 */
      setPlaybackRate(rate) { bridge.set('speed', rate).catch(() => {}); st.speed = rate; fire('ratechange', {}); },
      get playbackRate() { return st.speed; },
      set playbackRate(r) { this.setRate(r); },
      /** 画面调节：brightness/contrast/saturation/gamma，范围 -100~100，0 为默认 */
      async setVideoAdjust(adj) {
        if (!adj) return;
        const map = { brightness: 'brightness', contrast: 'contrast', saturation: 'saturation', gamma: 'gamma' };
        for (const key of Object.keys(map)) {
          if (adj[key] == null) continue;
          try { await bridge.set(map[key], Math.round(Number(adj[key]) || 0)); } catch (_) {}
        }
      },
      /** 截图到存档目录；baseDir 为存档根路径，name 为文件名前缀 */
      async screenshot(baseDir, name) { return bridge.screenshot(baseDir, name); },
      /** 切换硬解：d3d11va / nvenc / no */
      async setHwdec(mode) { return bridge.hwdec(mode); },
      destroy() {
        stopRectSync();
        if (fsKick) {
          document.removeEventListener('fullscreenchange', fsKick);
          document.removeEventListener('webkitfullscreenchange', fsKick);
          window.removeEventListener('resize', fsKick);
          window.removeEventListener('mpv-rect-sync', fsKick);
          fsKick = null; fsBound = false;
        }
        if (unsubResync) { try { unsubResync(); } catch (_) {} unsubResync = null; }
        if (unsub) { try { unsub(); } catch (_) {} unsub = null; }
        if (bridge && bridge.show) { try { bridge.show(false); } catch (_) {} }
        bridge.destroy().catch(() => {});
      },
      get underlying() { return bridge; },
    };
    return api;
  }

  return { create, ACTIVE };
})();
