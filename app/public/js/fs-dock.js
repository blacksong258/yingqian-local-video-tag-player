/* fs-dock.js — 全屏控制条浮层（dock.html，独立透明窗口，盖在 mpv 画面上方）
 * 与主窗口的播放页通过 BroadcastChannel('yq-fsdock') 双向通信：
 *   主窗口 → 这里：{type:'state', vis, t, d, paused, vol, muted, speed, adjust}
 *                 {type:'flash', text}  {type:'closePanel'}
 *   这里 → 主窗口：{type:'cmd', action, ...} 控制指令；{type:'activity'} 鼠标活动；
 *                 {type:'panel', id} 面板开关；{type:'h', h} 浮层窗口需要的高度
 */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const fmt = (t) => (window.Util && Util.fmtDuration ? (Util.fmtDuration(t) || '0:00') : '0:00');
  const icon = (n, s) => (window.Util && Util.icon ? Util.icon(n, s) : '');

  const stage = $('dk-stage');
  const seek = $('dk-seek'), track = $('dk-track'), fill = $('dk-fill'), knob = $('dk-knob');
  const nowEl = $('dk-now'), durEl = $('dk-dur');
  const ttime = $('dk-ttime'), playIco = $('dk-playico'), playLabel = $('dk-playlabel');
  const volEl = $('dk-vol'), volLabel = $('dk-vol-label'), muteBtn = $('dk-mute');
  const speedBtn = $('dk-speed'), shotBtn = $('dk-shot'), adjBtn = $('dk-adjust-btn');
  const speedPop = $('dk-speed-pop'), adjPop = $('dk-adj-pop');
  const back15 = $('dk-back15'), fwd15 = $('dk-fwd15'), playBtn = $('dk-playbtn'), exitBtn = $('dk-exit');

  const SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];
  const BC = ('BroadcastChannel' in window) ? new BroadcastChannel('yq-fsdock') : null;
  const post = (m) => { try { if (BC) BC.postMessage(m); } catch (_) {} };

  let st = { t: 0, d: 0, paused: true, vol: 0.5, muted: false, speed: 1, adjust: { brightness: 0, contrast: 0, saturation: 0, gamma: 0 } };
  let dragging = false, previewing = false, pendingT = null, lastCommit = 0, volDragging = false, volTimer = null;
  let panel = '';   // '' | 'speed' | 'adj'
  let flashTimer = null;

  /* 图标（复用 util.js 的 Util.icon） */
  function fillIcons() {
    back15.querySelector('.dk-ico').innerHTML = icon('rewind', 14);
    fwd15.querySelector('.dk-ico').innerHTML = icon('forward', 14);
    exitBtn.querySelector('.dk-ico').innerHTML = icon('shrink', 14);
    shotBtn.innerHTML = icon('image', 14);
    adjBtn.innerHTML = icon('sun', 14);
    speedBtn.textContent = (Number.isInteger(st.speed) ? st.speed.toFixed(1) : st.speed) + '×';
  }

  /* ---------- 状态绘制 ---------- */
  function paint() {
    const d = Number(st.d) || 0;
    const t = Number(st.t) || 0;
    const p = d > 0 ? Math.max(0, Math.min(1, t / d)) : 0;
    if (!dragging && !previewing) {
      const w = (p * 100).toFixed(2) + '%';
      fill.style.width = w;
      knob.style.left = w;
      if (!flashTimer) nowEl.textContent = fmt(t);
    }
    const durTxt = d > 0 ? fmt(d) : '--:--';
    if (durEl.textContent !== durTxt) durEl.textContent = durTxt;
    seek.classList.toggle('is-empty', !(d > 0));
    const tt = `${fmt(t)} / ${durTxt}`;
    if (ttime.textContent !== tt) ttime.textContent = tt;

    const lbl = st.paused ? '播放' : '暂停';
    if (playLabel.textContent !== lbl) playLabel.textContent = lbl;
    const pi = st.paused ? 'play' : 'pause';
    if (playIco.dataset.i !== pi) { playIco.dataset.i = pi; playIco.innerHTML = icon(pi, 14); }

    if (!volDragging) {
      const pct = Math.round((Number(st.vol) || 0) * 100);
      volEl.value = String(pct);
      volLabel.textContent = st.muted || pct === 0 ? '静音' : pct + '%';
      const mi = st.muted || pct === 0 ? 'volumeOff' : 'volume';
      if (muteBtn.dataset.i !== mi) { muteBtn.dataset.i = mi; muteBtn.innerHTML = icon(mi, 14); }
    }

    const sp = Number(st.speed) || 1;
    const spTxt = (Number.isInteger(sp) ? sp.toFixed(1) : sp) + '×';
    if (speedBtn.textContent !== spTxt) speedBtn.textContent = spTxt;
    if (st.adjust) {
      adjPop.querySelectorAll('input[data-adj]').forEach((el) => {
        const k = el.dataset.adj;
        const val = String(Number(st.adjust[k]) || 0);
        if (el.value !== val) el.value = val;
        const b = adjPop.querySelector(`[data-adjval="${k}"]`);
        if (b && b.textContent !== val) b.textContent = val;
      });
    }
  }

  function onState(m) {
    st = Object.assign({}, st, m);
    stage.classList.toggle('dock-idle', !m.vis);
    paint();
  }

  function flash(text) {
    if (!text) return;
    clearTimeout(flashTimer);
    nowEl.textContent = text;
    nowEl.classList.add('dk-flash');
    flashTimer = setTimeout(() => {
      flashTimer = null;
      nowEl.classList.remove('dk-flash');
      paint();
    }, 1600);
  }

  /* ---------- 浮层窗口高度（弹出面板时变高） ---------- */
  let lastH = 0;
  function reportHeight() {
    let extra = 0;
    if (panel === 'speed') extra = speedPop.offsetHeight + 14;
    else if (panel === 'adj') extra = adjPop.offsetHeight + 14;
    const h = 76 + extra;
    if (h !== lastH) { lastH = h; post({ type: 'h', h }); }
  }
  function setPanel(name) {
    if (name === panel) name = '';
    panel = name;
    speedPop.classList.toggle('show', panel === 'speed');
    adjPop.classList.toggle('show', panel === 'adj');
    if (panel === 'speed') paintSpeedPop();
    post({ type: 'panel', id: panel });
    reportHeight();
    post({ type: 'activity' });
  }

  /* ---------- 倍速菜单 ---------- */
  function paintSpeedPop() {
    const cur = Number(st.speed) || 1;
    speedPop.querySelectorAll('.dk-item').forEach((b) => {
      const s = Number(b.dataset.rate);
      b.classList.toggle('on', Math.abs(s - cur) < 0.001);
      b.textContent = (Math.abs(s - cur) < 0.001 ? '● ' : '○ ') + s + '×';
    });
  }
  SPEEDS.forEach((s) => {
    const b = document.createElement('button');
    b.className = 'dk-item';
    b.dataset.rate = String(s);
    b.textContent = s + '×';
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      post({ type: 'cmd', action: 'speed', rate: s });
      setPanel('');
      flash('速度 ' + s + '×');
    });
    speedPop.appendChild(b);
  });

  /* ---------- 进度条（点击 / 拖动跳转） ---------- */
  const THROTTLE = 90;
  function ratioAt(clientX) {
    const r = track.getBoundingClientRect();
    return Math.max(0, Math.min(1, (clientX - r.left) / Math.max(1, r.width)));
  }
  function seekTo(clientX, force) {
    const d = Number(st.d) || 0;
    if (!(d > 0)) return;
    const ratio = ratioAt(clientX);
    const t = Math.max(0, Math.min(ratio * d, Math.max(0, d - 0.15)));
    const w = (ratio * 100).toFixed(2) + '%';
    fill.style.width = w;
    knob.style.left = w;
    nowEl.textContent = fmt(t);
    pendingT = t;
    const now = Date.now();
    if (force || now - lastCommit >= THROTTLE) {
      lastCommit = now; pendingT = null;
      post({ type: 'cmd', action: 'seek', t });
    }
  }
  seek.addEventListener('pointerdown', (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    e.preventDefault();
    dragging = true; previewing = false;
    seek.classList.add('is-drag');
    try { seek.setPointerCapture(e.pointerId); } catch (_) {}
    seekTo(e.clientX, true);
    post({ type: 'activity' });
  });
  seek.addEventListener('pointermove', (e) => {
    if (dragging) { e.preventDefault(); seekTo(e.clientX, false); return; }
    const d = Number(st.d) || 0;
    if (!(d > 0)) return;
    seek.classList.add('is-preview');
    previewing = true;
    nowEl.textContent = fmt(ratioAt(e.clientX) * d);
  });
  const endDrag = (e) => {
    if (!dragging) return;
    dragging = false;
    seek.classList.remove('is-drag');
    try { seek.releasePointerCapture(e.pointerId); } catch (_) {}
    const t = pendingT; pendingT = null;
    if (t != null) post({ type: 'cmd', action: 'seek', t });
    paint();
    setTimeout(() => { previewing = false; seek.classList.remove('is-preview'); paint(); }, 700);
  };
  seek.addEventListener('pointerup', endDrag);
  seek.addEventListener('pointercancel', endDrag);
  seek.addEventListener('pointerleave', () => {
    if (dragging) return;
    previewing = false;
    seek.classList.remove('is-preview');
    paint();
  });
  seek.addEventListener('click', (e) => e.stopPropagation());

  /* ---------- 按钮 ---------- */
  function hold(btn, dir) {
    let pressed = false;
    const down = (e) => {
      if (e.button !== undefined && e.button !== 0) return;
      e.preventDefault();
      if (pressed) return;
      pressed = true;
      post({ type: 'cmd', action: 'seekHold', dir, on: true });
    };
    const up = () => { if (!pressed) return; pressed = false; post({ type: 'cmd', action: 'seekHold', dir, on: false }); };
    btn.addEventListener('mousedown', down);
    btn.addEventListener('mouseup', up);
    btn.addEventListener('mouseleave', up);
    btn.addEventListener('touchstart', down, { passive: false });
    btn.addEventListener('touchend', up);
    btn.addEventListener('click', (e) => e.preventDefault());
  }
  hold(back15, -1);
  hold(fwd15, 1);

  playBtn.addEventListener('click', () => post({ type: 'cmd', action: 'toggle' }));
  exitBtn.addEventListener('click', () => post({ type: 'cmd', action: 'exitfs' }));
  muteBtn.addEventListener('click', () => post({ type: 'cmd', action: 'mute' }));

  volEl.addEventListener('input', () => {
    const pct = Math.max(0, Math.min(100, Number(volEl.value) || 0));
    volDragging = true;
    volLabel.textContent = pct === 0 ? '静音' : pct + '%';
    post({ type: 'cmd', action: 'volume', v: pct });
    clearTimeout(volTimer);
    volTimer = setTimeout(() => { volDragging = false; }, 450);
  });

  speedBtn.addEventListener('click', (e) => { e.stopPropagation(); setPanel('speed'); });
  adjBtn.addEventListener('click', (e) => { e.stopPropagation(); setPanel('adj'); });
  shotBtn.addEventListener('click', () => { post({ type: 'cmd', action: 'shot' }); post({ type: 'activity' }); });

  adjPop.querySelectorAll('input[data-adj]').forEach((el) => {
    el.addEventListener('input', () => {
      const key = el.dataset.adj;
      const val = Math.round(Number(el.value) || 0);
      const b = adjPop.querySelector(`[data-adjval="${key}"]`);
      if (b) b.textContent = String(val);
      post({ type: 'cmd', action: 'adjust', key, val });
    });
  });
  $('dk-adj-reset').addEventListener('click', () => {
    post({ type: 'cmd', action: 'adjustReset' });
    flash('画面已恢复默认');
  });

  /* 点面板外部关闭面板 */
  document.addEventListener('pointerdown', (e) => {
    if (!panel) return;
    const t = e.target;
    if (speedPop.contains(t) || adjPop.contains(t) || speedBtn.contains(t) || adjBtn.contains(t)) return;
    setPanel('');
  });
  /* 鼠标离开浮层窗口（移到视频画面）时收起面板 */
  window.addEventListener('mouseout', (e) => { if (!e.relatedTarget && panel) setPanel(''); });

  /* ---------- 鼠标活动：重置主窗口的 2 秒自动隐藏计时 ---------- */
  let lastAct = 0;
  const act = () => {
    const now = Date.now();
    if (now - lastAct < 50) return;
    lastAct = now;
    post({ type: 'activity' });
  };
  ['mousemove', 'pointermove', 'pointerdown', 'mousedown', 'wheel', 'mouseenter'].forEach((n) => {
    document.addEventListener(n, act, { capture: true, passive: true });
  });

  /* ---------- 来自主窗口的消息 ---------- */
  if (BC) {
    BC.onmessage = (e) => {
      const m = (e && e.data) || {};
      if (m.type === 'state') onState(m);
      else if (m.type === 'flash') flash(m.text);
      else if (m.type === 'closePanel') { if (panel) setPanel(''); }
    };
  }

  fillIcons();
  paint();
  post({ type: 'hello' });
})();
