/* view-player.js — 播放详情页 */
window.PlayerView = (function () {
  const { esc, icon } = Util;
  let cleanup = null;
  let mse = null;
  let mpvVideo = null;   // mpv 适配器（桌面版）；浏览器里为 null
  let playInfo = null;
  let activeMode = '';
  let triedFallback = false;
  let tagPopDispose = null;   // 标签下拉浮层（挂在 body 上）的清理函数

  const MPV_ON = () => !!(window.MpvVideo && window.MpvVideo.ACTIVE());

  function tagEditorHtml(id) {
    const tags = St.tagsOf(id);
    return `<div class="tag-editor" id="pl-tags">
      ${tags.map((t) => {
        const auto = St.isAutoTag(t);
        const color = esc(t.color || Util.colorFor(t.name));
        // 「发射 N 次」是发射按钮自动挂上来的系统标签：只展示、不能手动移除或手动添加
        return `<span class="chip tag-chip${auto ? ' is-auto' : ''}" data-tagchip="${t.id}" title="${auto ? '点击「发射」后自动生成，次数随发射自动更新' : ''}" style="background:color-mix(in srgb, ${color} 18%, transparent);border-color:color-mix(in srgb, ${color} 42%, transparent)">
        <i class="dot" style="background:${color}"></i><span class="tag-jump" data-tagjump="${t.id}" title="点击查看带「${esc(t.name)}」标签的视频（按住 Ctrl / ⌘ 可多选）">${esc(t.name)}</span>
        ${auto ? '' : `<button data-untag="${t.id}" title="移除标签">${icon('x')}</button>`}</span>`;
      }).join('')}
      <span class="tag-input-wrap">
        <input class="mini-input" id="pl-tag-input" placeholder="+ 添加标签" autocomplete="off" spellcheck="false" />
      </span>
    </div>`;
  }

  /* ---------- 标签 / 女优 / 片商 点击跳转筛选 ----------
   * 统一入口：清掉其它筛选维度，只留下点击的这一项，然后回到视频库看结果。
   * 标签支持 Ctrl / ⌘ 叠加多选（与视频库卡片上的标签点击语义一致）。
   */
  function jumpFilter(patch) {
    // 记住来源播放页，视频库筛选条据此显示「返回播放」按钮
    St.returnToPlayer = St.playerId;
    St.saveSettings({
      search: '', filterFolderId: 'all',
      filterTagIds: [], filterActress: 'all', filterStudio: 'all',
      ...patch,
    });
    App.go('library');
  }
  function jumpByTag(tagId, additive) {
    if (additive) {
      const set = new Set(St.settings.filterTagIds || []);
      if (set.has(tagId)) set.delete(tagId); else set.add(tagId);
      jumpFilter({ filterTagIds: [...set] });
    } else {
      jumpFilter({ filterTagIds: [tagId] });
    }
  }

  /** 标签面板下方的「女优 / 片商」可点击 chip，数据来自刮削元数据 */
  function facetJumpHtml(id) {
    const acts = St.facetNamesOf(id, 'actress');
    const studios = St.facetNamesOf(id, 'studio');
    if (!acts.length && !studios.length) return '';
    const chips = (kind, names) => names.map((name) => `<button class="facet-chip ${kind}" data-facetjump="${kind}" data-facetname="${esc(name)}" title="点击只看${kind === 'actress' ? '女优' : '片商'}「${esc(name)}」的视频">${icon(kind === 'actress' ? 'star' : 'film', 12)}<span>${esc(name)}</span></button>`).join('');
    return `<div class="facet-jump" id="pl-facet-jump">
      ${acts.length ? `<div class="fj-row"><span class="fj-label">${icon('star', 12)}女优</span>${chips('actress', acts)}</div>` : ''}
      ${studios.length ? `<div class="fj-row"><span class="fj-label">${icon('film', 12)}片商</span>${chips('studio', studios)}</div>` : ''}
    </div>`;
  }

  /* ---------- 「发射」面板 ----------
   * 面板保持精简：飞机按钮 + 计数 + 「详细时间」入口。
   * 点击「详细时间」弹出按日期浏览的详情窗口，里面可以删单条 / 删整天，误点还能一键撤销。
   */
  const launchState = {
    items: [], total: 0,
    month: new Date(), day: '',
    busy: false,
    lastId: '',          // 最近一次发射，供「撤销这次」使用
    detailApi: null,     // 详细时间弹窗
    videoId: '',         // 当前正在看的这一部
    videoCount: 0,       // 这一部累计发射了几次
  };

  function pad2(n) { return String(n).padStart(2, '0'); }
  function dayKey(d) { return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; }
  function dayFromKey(k) {
    const a = String(k).split('-').map(Number);
    return new Date(a[0], (a[1] || 1) - 1, a[2] || 1);
  }
  function clockOf(at) {
    const d = new Date(at);
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }
  const WEEK_CN = ['日', '一', '二', '三', '四', '五', '六'];
  function dayLabel(k) {
    const d = dayFromKey(k);
    return `${d.getMonth() + 1} 月 ${d.getDate()} 日 · 周${WEEK_CN[d.getDay()]}`;
  }

  function launchHtml() {
    return `<div class="panel launch-panel" id="pl-launch">
      <h4><span class="ln-h4-emoji">✈️</span>发射<span class="badge ln-badge" id="ln-total-badge" style="margin-left:auto">共 0 次</span></h4>
      <div class="ln-mine" id="ln-mine">本片还没发射过</div>
      <button class="ln-go" id="ln-go" title="点击发射，记录此刻"><span class="ln-emoji" id="ln-emoji">✈️</span><span>发射</span></button>
      <div class="ln-feedback" id="ln-feedback">点一下飞机，就会记下此刻的时间</div>
      <div class="ln-undo-row" id="ln-undo-row" hidden>
        <button class="ln-undo" id="ln-undo" title="误点了？立刻撤销这次发射">↩ 撤销这次</button>
      </div>
      <div class="ln-summary">
        <div><b id="ln-total">0</b><span>累计发射</span></div>
        <div><b id="ln-today">0</b><span>今日</span></div>
        <div><b id="ln-days">0</b><span>发射天数</span></div>
      </div>
      <div class="ln-foot">
        <span id="ln-last">最近：—</span>
        <button class="ln-detail-btn" id="ln-detail" title="查看每次发射的日期与具体时间">${icon('calendar', 12)}详细时间 ›</button>
      </div>
    </div>`;
  }

  /** 详情弹窗骨架；日历 / 日期列表 / 时间列表由 paintLaunchDetail 填充 */
  function launchDetailHtml() {
    return `<div class="ln-detail" id="ln-detail-body">
      <div class="ln-detail-tip">点日期可查看当天每次发射的具体时刻。误点的记录可以单条删除，也可以把整个日期删掉；删除后累计次数会同步减少。</div>
      <div class="ln-cal-head">
        <button class="ln-nav" id="ln-prev" title="上个月">‹</button>
        <b id="ln-month">—</b>
        <button class="ln-nav" id="ln-next" title="下个月">›</button>
        <button class="ln-today" id="ln-today-btn">今天</button>
      </div>
      <div class="ln-week">${WEEK_CN.map((w) => `<span>${w}</span>`).join('')}</div>
      <div class="ln-cal" id="ln-cal"></div>
      <div class="ln-day-list" id="ln-day-list"></div>
      <div class="ln-day-head">
        <b id="ln-day-title">—</b><span id="ln-day-count"></span>
        <button class="ln-del-day" id="ln-del-day" disabled>删除这一天</button>
      </div>
      <div class="ln-times" id="ln-times"></div>
      <div class="ln-foot">
        <span id="ln-detail-total">共 0 条记录</span>
        <button class="ln-clear" id="ln-clear">清空全部</button>
      </div>
    </div>`;
  }

  /** 按日期分组（新记录在前），没有 day 字段的老数据按时间戳现算 */
  function launchByDay() {
    const map = new Map();
    for (const it of launchState.items) {
      const k = it.day || dayKey(new Date(it.at));
      if (!map.has(k)) map.set(k, []);
      map.get(k).push(it);
    }
    for (const arr of map.values()) arr.sort((a, b) => b.at - a.at);
    return map;
  }

  function setLnText(id, text) {
    const e = document.getElementById(id);
    if (e) e.textContent = text;
  }

  function paintLaunchSummary(map) {
    const total = Math.max(Number(launchState.total) || 0, launchState.items.length);
    setLnText('ln-total', total);
    setLnText('ln-total-badge', `共 ${total} 次`);
    setLnText('ln-today', (map.get(dayKey(new Date())) || []).length);
    setLnText('ln-days', map.size);
    const last = launchState.items.reduce((m, it) => (!m || it.at > m.at ? it : m), null);
    setLnText('ln-last', last ? `最近 ${clockOf(last.at)}` : '最近：—');
    // 这一部自己的次数：和「累计发射」分开，用户想知道的往往是「这部看过几次」
    const mine = Number(launchState.videoCount) || 0;
    const mineEl = document.getElementById('ln-mine');
    if (mineEl) {
      mineEl.textContent = mine ? `本片已发射 ${mine} 次` : '本片还没发射过';
      mineEl.classList.toggle('has', mine > 0);
    }
  }

  function paintLaunchCalendar(map) {
    const cal = document.getElementById('ln-cal');
    if (!cal) return;
    const cur = launchState.month;
    const y = cur.getFullYear(), m = cur.getMonth();
    setLnText('ln-month', `${y} 年 ${m + 1} 月`);
    const lead = new Date(y, m, 1).getDay();
    const days = new Date(y, m + 1, 0).getDate();
    const today = dayKey(new Date());
    let html = '';
    for (let i = 0; i < lead; i++) html += '<span class="ln-cell empty"></span>';
    for (let d = 1; d <= days; d++) {
      const k = `${y}-${pad2(m + 1)}-${pad2(d)}`;
      const n = (map.get(k) || []).length;
      const cls = ['ln-cell'];
      if (k === today) cls.push('today');
      if (n) cls.push('has');
      if (k === launchState.day) cls.push('on');
      html += `<button class="${cls.join(' ')}" data-lnday="${k}" title="${k}${n ? ' · ' + n + ' 次发射' : ''}"><span>${d}</span>${n ? `<i>${n > 9 ? '9+' : n}</i>` : ''}</button>`;
    }
    cal.innerHTML = html;
  }

  /** 所有有记录的日期（按时间倒序），点一下就跳到那天，方便按日期浏览历史 */
  function paintLaunchDayList(map) {
    const box = document.getElementById('ln-day-list');
    if (!box) return;
    const keys = [...map.keys()].sort().reverse();
    if (!keys.length) {
      box.innerHTML = '<span class="ln-hint">还没有记录，点一下飞机开始</span>';
      return;
    }
    box.innerHTML = '<span class="ln-hint">按日期浏览</span>' + keys.map((k) =>
      `<button class="ln-day-chip ${k === launchState.day ? 'on' : ''}" data-lnday2="${k}" title="${k}">${k.slice(5).replace('-', '/')}<i>${map.get(k).length}</i></button>`).join('');
  }

  function paintLaunchTimes(map) {
    const box = document.getElementById('ln-times');
    const k = launchState.day;
    setLnText('ln-day-title', dayLabel(k));
    const list = map.get(k) || [];
    setLnText('ln-day-count', list.length ? `${list.length} 次` : '');
    if (!box) return;
    if (!list.length) {
      box.innerHTML = '<div class="ln-empty">这一天还没有发射记录</div>';
      return;
    }
    box.innerHTML = list.map((it, i) => `<div class="ln-time-row">
      <span class="ln-seq">第 ${it.n || list.length - i} 次</span>
      <b>${clockOf(it.at)}</b>
      ${it.title ? `<span class="ln-which" title="${esc(it.title)}">${esc(it.title)}</span>` : '<span class="ln-which none">（旧记录）</span>'}
      <span class="ln-date">${esc(it.day || k)}</span>
      <button class="ln-del" data-lndel="${esc(it.id)}" title="删除这条记录">${icon('x', 11)}</button>
    </div>`).join('');
  }

  function paintLaunch() {
    // 同步侧边栏「发射次数」小统计（初值与每次增删都会走到这里）
    St.launchTotal = launchState.total;
    if (window.App && App.updateChrome) App.updateChrome();
    const compact = document.getElementById('pl-launch');
    const detail = document.getElementById('ln-detail-body');
    if (!compact && !detail) return;
    const map = launchByDay();
    paintLaunchSummary(map);
    if (detail) paintLaunchDetail(map);
  }

  function paintLaunchDetail(map) {
    paintLaunchCalendar(map);
    paintLaunchDayList(map);
    paintLaunchTimes(map);
    const n = (map.get(launchState.day) || []).length;
    const del = document.getElementById('ln-del-day');
    if (del && confirmState.key !== 'day') {
      del.disabled = !n;
      del.textContent = n ? `删除这 ${n} 条` : '删除这一天';
    }
    setLnText('ln-detail-total', `共 ${map.size} 天 · ${launchState.items.length} 条记录`);
  }

  function shiftLaunchMonth(delta) {
    const c = launchState.month;
    launchState.month = new Date(c.getFullYear(), c.getMonth() + delta, 1);
    paintLaunch();
  }

  /* 删除类操作用「再点一次确认」，既防误触，也不会在弹窗里再套一层弹窗 */
  const confirmState = { key: '', timer: null };
  function armTwoStep(key, btn, label) {
    if (confirmState.key === key) {
      clearTimeout(confirmState.timer);
      confirmState.key = '';
      btn.classList.remove('armed');
      btn.textContent = label;
      return true;
    }
    clearTimeout(confirmState.timer);
    confirmState.key = key;
    btn.classList.add('armed');
    btn.textContent = '再点一次确认';
    confirmState.timer = setTimeout(() => {
      confirmState.key = '';
      const b = document.getElementById(btn.id);
      if (b) { b.classList.remove('armed'); b.textContent = label; }
    }, 4000);
    return false;
  }

  function showUndo(id, text) {
    launchState.lastId = id;
    const fb = document.getElementById('ln-feedback');
    if (fb) {
      fb.textContent = text;
      fb.classList.remove('flash'); void fb.offsetWidth; fb.classList.add('flash');
    }
    const row = document.getElementById('ln-undo-row');
    if (row) row.hidden = false;
  }

  function hideUndo() {
    launchState.lastId = '';
    const row = document.getElementById('ln-undo-row');
    if (row) row.hidden = true;
  }

  /** 记录被删掉后重算「本片几次」，并让标签数据跟上（后台静默刷新） */
  function syncMineCount() {
    const vid = St.playerId || '';
    launchState.videoId = vid;
    launchState.videoCount = vid ? launchState.items.filter((x) => x.videoId === vid).length : 0;
    St.reload().then(() => {
      if (window.App && App.updateChrome) App.updateChrome();
      if (St.playerId === vid) refreshTagEditor(vid);
    }).catch(() => {});
  }

  /** 重画播放页「标签与分类」里的标签面板（发射 / 撤销 / 删除记录后自动标签会变） */
  function refreshTagEditor(id) {
    const wrap = document.getElementById('pl-tags');
    if (!wrap) return;
    wrap.outerHTML = tagEditorHtml(id);
    bindTagChips(id);
    bindTagInput(id);
  }

  async function deleteLaunchOne(id, message) {
    try {
      const res = await API.removeLaunch(id);
      launchState.items = launchState.items.filter((x) => x.id !== id);
      launchState.total = Number(res && res.total) || launchState.items.length;
      syncMineCount();
      if (launchState.lastId === id) hideUndo();
      paintLaunch();
      UI.toast(message || '已删除这条发射记录', 'ok');
    } catch (e) { UI.toast(e.message, 'error'); }
  }

  async function undoLastLaunch() {
    const id = launchState.lastId;
    if (!id) return;
    await deleteLaunchOne(id, '已撤销这次发射');
    const fb = document.getElementById('ln-feedback');
    if (fb) fb.textContent = '已撤销，随时可以再发射';
  }

  async function clearAllLaunches() {
    try {
      await API.clearLaunches();
      launchState.items = [];
      launchState.total = 0;
      syncMineCount();
      hideUndo();
      paintLaunch();
      UI.toast('发射记录已清空', 'ok');
    } catch (e) { UI.toast(e.message, 'error'); }
  }

  async function deleteLaunchDay() {
    const k = launchState.day;
    const n = (launchByDay().get(k) || []).length;
    if (!n) return;
    try {
      const res = await API.removeLaunchDay(k);
      launchState.items = launchState.items.filter((x) => (x.day || dayKey(new Date(x.at))) !== k);
      launchState.total = Number(res && res.total) || launchState.items.length;
      syncMineCount();
      hideUndo();
      paintLaunch();
      UI.toast(`已删除「${k}」的 ${n} 条发射记录`, 'ok');
    } catch (e) { UI.toast(e.message, 'error'); }
  }

  async function onLaunchDetailClick(e) {
    const b = e.target.closest('button');
    if (!b || b.disabled) return;
    const k = b.dataset.lnday || b.dataset.lnday2;
    if (k) {
      launchState.day = k;
      if (b.dataset.lnday2) launchState.month = dayFromKey(k);
      clearTimeout(confirmState.timer);
      confirmState.key = '';
      paintLaunch();
      return;
    }
    if (b.id === 'ln-prev') { shiftLaunchMonth(-1); return; }
    if (b.id === 'ln-next') { shiftLaunchMonth(1); return; }
    if (b.id === 'ln-today-btn') {
      launchState.month = new Date();
      launchState.day = dayKey(new Date());
      paintLaunch();
      return;
    }
    if (b.dataset.lndel) { await deleteLaunchOne(b.dataset.lndel); return; }
    if (b.id === 'ln-del-day') {
      const n = (launchByDay().get(launchState.day) || []).length;
      if (!n) return;
      if (armTwoStep('day', b, `删除这 ${n} 条`)) await deleteLaunchDay();
      return;
    }
    if (b.id === 'ln-clear') {
      if (!launchState.items.length) { UI.toast('还没有发射记录'); return; }
      if (armTwoStep('clear', b, '清空全部')) await clearAllLaunches();
    }
  }

  function openLaunchDetail() {
    if (launchState.detailApi && launchState.detailApi.overlay.isConnected) return;
    launchState.month = new Date();
    launchState.day = dayKey(new Date());
    const api = UI.modal({
      title: '发射 · 详细时间',
      width: 560,
      body: launchDetailHtml(),
      actions: [{ label: '关闭' }],
      onClose: () => { launchState.detailApi = null; },
    });
    launchState.detailApi = api;
    api.body.addEventListener('click', onLaunchDetailClick);
    paintLaunch();
  }

  function closeLaunchDetail() {
    clearTimeout(confirmState.timer);
    confirmState.key = '';
    const api = launchState.detailApi;
    launchState.detailApi = null;
    if (api) { try { api.close(); } catch (e) {} }
  }

  async function doLaunch() {
    if (launchState.busy) return;
    launchState.busy = true;
    const emoji = document.getElementById('ln-emoji');
    if (emoji) { emoji.classList.remove('fly'); void emoji.offsetWidth; emoji.classList.add('fly'); }
    try {
      const vid = St.playerId || '';
      const res = await API.addLaunch({ videoId: vid });
      if (!res || !res.item) throw new Error('记录失败');
      launchState.items.push(res.item);
      launchState.total = Number(res.total) || launchState.items.length;
      launchState.videoId = res.item.videoId || vid;
      // 服务端会顺手维护「发射 N 次」标签，并把这部片的累计次数一起返回
      launchState.videoCount = Number(res.videoCount) || 0;
      launchState.day = res.item.day || dayKey(new Date(res.item.at));
      launchState.month = dayFromKey(launchState.day);
      paintLaunch();
      // 标签变了：后台静默刷一次数据，让视频库/侧边栏立刻能筛到「发射 N 次」，
      // 但不要 await，免得发射按钮等一下才响应；顺便把播放页标签面板也刷新出来
      St.reload().then(() => {
        if (window.App && App.updateChrome) App.updateChrome();
        if (St.playerId === vid) refreshTagEditor(vid);
      }).catch(() => {});
      // 反馈只留很短的一行；完整日期时间在「详细时间」弹窗里看
      showUndo(res.item.id, `第 ${res.item.n} 次 · ${clockOf(res.item.at)}`);
      UI.toast(res.videoCount ? `✈️ 已发射 · 本片第 ${res.videoCount} 次` : `✈️ 已发射 · 第 ${res.item.n} 次`, 'ok', 1600);
    } catch (e) {
      UI.toast((e && e.message) || '发射记录失败', 'error');
    } finally {
      launchState.busy = false;
    }
  }

  async function initLaunch() {
    const panel = document.getElementById('pl-launch');
    if (!panel) return;
    launchState.month = new Date();
    launchState.day = dayKey(new Date());
    hideUndo();
    const bindClick = (id, fn) => { const b = document.getElementById(id); if (b) b.addEventListener('click', fn); };
    bindClick('ln-go', doLaunch);
    bindClick('ln-detail', openLaunchDetail);
    bindClick('ln-undo', undoLastLaunch);
    try {
      const res = await API.launches();
      if (!panel.isConnected) return;
      launchState.items = Array.isArray(res.items) ? res.items : [];
      launchState.total = Number(res.total) || launchState.items.length;
      // 统计这一部自己的发射次数（更早没有 videoId 的记录无法归属，不参与）
      launchState.videoId = St.playerId || '';
      launchState.videoCount = launchState.videoId
        ? launchState.items.filter((x) => x.videoId === launchState.videoId).length
        : 0;
      paintLaunch();
    } catch (e) {
      if (panel.isConnected) UI.toast((e && e.message) || '读取发射记录失败', 'error');
    }
  }

  /* ---------- 音量：恢复上次设置 + 改动自动写回 ---------- */
  let volSaveTimer = null;
  let pendingVol = null;

  function savedVolume() {
    const n = Number(St.settings && St.settings.volume);
    return Number.isFinite(n) ? Util.clamp(n, 0, 1) : 0.5;
  }

  function paintVolume(video) {
    const slider = document.getElementById('pl-vol');
    const label = document.getElementById('pl-vol-label');
    const mute = document.getElementById('pl-mute');
    const pct = Math.round((video.volume || 0) * 100);
    if (slider) slider.value = String(pct);
    if (label) label.textContent = video.muted || pct === 0 ? '静音' : pct + '%';
    if (mute) mute.innerHTML = icon(video.muted || pct === 0 ? 'volumeOff' : 'volume', 14);
  }

  function flushVolumeSave() {
    clearTimeout(volSaveTimer);
    volSaveTimer = null;
    if (!pendingVol) return;
    const p = pendingVol;
    pendingVol = null;
    API.patchSettings(p).catch(() => {});
  }

  function onVolumeChange() {
    // ★ 不能从 e.currentTarget 取播放器：mpv 适配器触发的是自定义事件，传的是空对象，
    //   那样取到 undefined，整段保存逻辑直接失效（音量怎么调都记不住）。
    //   统一从 videoEl() 取当前正在用的播放器（mpv 适配器 / 原生 video 都可以）。
    const video = videoEl();
    if (!video) return;
    paintVolume(video);
    const vol = Number(video.volume || 0), muted = !!video.muted;
    if (Math.abs(vol - Number(St.settings.volume)) < 0.001 && muted === !!St.settings.muted) return;
    St.settings.volume = vol;
    St.settings.muted = muted;
    pendingVol = { volume: vol, muted };
    clearTimeout(volSaveTimer);
    volSaveTimer = setTimeout(flushVolumeSave, 350);
  }

  function initVolume(video) {
    const vol = savedVolume();
    const muted = !!(St.settings && St.settings.muted);
    try {
      video.volume = vol;
      video.muted = muted;
      // 浏览器自己也会记住元素音量，两个属性一起设，避免换片子时被覆盖
      video.defaultVolume = vol;
      video.defaultMuted = muted;
    } catch (e) {}
    paintVolume(video);
    video.addEventListener('volumechange', onVolumeChange);
    const slider = document.getElementById('pl-vol');
    if (slider) slider.addEventListener('input', () => {
      const pct = Util.clamp(Number(slider.value) || 0, 0, 100);
      video.volume = pct / 100;
      if (pct > 0) video.muted = false;
      paintVolume(video);
    });
    const mute = document.getElementById('pl-mute');
    if (mute) mute.addEventListener('click', () => {
      if (video.muted || video.volume === 0) {
        video.muted = false;
        if (video.volume === 0) video.volume = savedVolume() || 0.5;
      } else video.muted = true;
      paintVolume(video);
    });
  }

  /* ---------- PotPlayer 风格：倍速 / 截图 / 画面调节（仅 mpv 模式） ---------- */
  const SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];
  let curSpeed = 1;

  function savedSpeed() {
    const n = Number(St.settings && St.settings.mpvSpeed);
    return Number.isFinite(n) && n > 0 ? n : 1;
  }
  function paintSpeed() {
    const b = document.getElementById('pl-speed');
    if (b) b.textContent = (Number.isInteger(curSpeed) ? curSpeed.toFixed(1) : curSpeed) + '×';
  }
  function applySpeed(rate, persist) {
    const v = videoEl();
    if (!v) return;
    curSpeed = rate;
    try { if (v._isMpv) v.setRate(rate); else v.playbackRate = rate; } catch (e) {}
    paintSpeed();
    pushDockState(true);
    if (persist) St.saveSettings({ mpvSpeed: rate });
  }
  function openSpeedMenu(anchor) {
    const r = anchor.getBoundingClientRect();
    const items = SPEEDS.map((s) => ({
      label: (Math.abs(s - curSpeed) < 0.001 ? '● ' : '○ ') + s + '×',
      onClick: () => { applySpeed(s, true); UI.toast('播放速度 ' + s + '×', null, 1000); },
    }));
    UI.contextMenu(r.left, r.bottom + 6, items);
  }

  function savedVideoAdjust() {
    const a = St.settings && St.settings.videoAdjust;
    const out = { brightness: 0, contrast: 0, saturation: 0, gamma: 0 };
    if (a && typeof a === 'object') {
      for (const k of Object.keys(out)) {
        const n = Number(a[k]);
        out[k] = Number.isFinite(n) ? Util.clamp(n, -100, 100) : 0;
      }
    }
    return out;
  }
  function paintVideoAdjust(adj) {
    document.querySelectorAll('.adj-range').forEach((el) => {
      const k = el.dataset.adj;
      if (k && adj[k] != null) {
        el.value = String(adj[k]);
        const lab = document.querySelector(`[data-adjval="${k}"]`);
        if (lab) lab.textContent = String(adj[k]);
      }
    });
  }
  function applyVideoAdjust(adj, persist) {
    const v = videoEl();
    if (v && v._isMpv) v.setVideoAdjust(adj).catch(() => {});
    paintVideoAdjust(adj);
    if (persist) St.saveSettings({ videoAdjust: adj });
  }
  function toggleTools(force) {
    const panel = document.getElementById('pl-tools');
    if (!panel) return;
    const show = force == null ? panel.style.display === 'none' : !!force;
    panel.style.display = show ? '' : 'none';
  }

  let shotBusy = false;
  async function takeScreenshot() {
    const v = videoEl();
    if (!v || !v._isMpv || !window.Mpv) { UI.toast('截图仅在桌面版 mpv 播放时可用'); return; }
    if (shotBusy) return;
    shotBusy = true;
    try {
      const src = St.sys && St.sys.archiveDir;
      if (!src) throw new Error('找不到存档目录');
      const base = (St.videoById(St.playerId) || {}).fileName || 'shot';
      const res = await window.Mpv.screenshot(src, base.replace(/\.[^.]+$/, ''));
      const p = (res && res.path) || '';
      UI.toast('已截图：' + (p ? p.split(/[\\/]/).pop() : '保存成功'), 'ok', 2200);
      if (fsDockNative) dockPost({ type: 'flash', text: '已截图' });
    } catch (e) {
      UI.toast('截图失败：' + (e.message || e), 'error');
      if (fsDockNative) dockPost({ type: 'flash', text: '截图失败' });
    } finally { shotBusy = false; }
  }

  function metaHtml(id) {
    const m = St.metaOf(id);
    if (!m) {
      return `<div class="panel" id="pl-meta">
        <h4>${icon('sparkles')}刮削信息</h4>
        <p style="margin:0;font-size:12.5px;color:var(--text-mute);line-height:1.7">还没有刮削数据。刮削数据与自定义标签相互独立，可随时重新刮削或更换匹配。</p>
        <button class="btn primary sm" id="pl-scrape" style="margin-top:10px;width:100%;justify-content:center">${icon('sparkles')}开始刮削</button>
      </div>`;
    }
    return `<div class="panel" id="pl-meta">
      <h4>${icon('sparkles')}刮削信息<span class="badge scraped" style="margin-left:auto">${esc(m.sourceName || '自定义源')}</span></h4>
      <div class="meta-head">
        ${m.posterFile ? `<img class="meta-poster" src="/api/videos/${id}/poster" alt="" />` : ''}
        <div class="meta-head-info">
          <b>${esc(m.title || '')}</b>
          ${m.originalTitle && m.originalTitle !== m.title ? `<span>${esc(m.originalTitle)}</span>` : ''}
          <span>${[m.code, m.year, m.rating ? '★ ' + m.rating : ''].filter(Boolean).map(esc).join(' · ') || '—'}</span>
          ${(m.actresses && m.actresses.length) ? `<span>女优：${esc(m.actresses.join('、'))}</span>` : ''}
          ${m.studio ? `<span>片商：${esc(m.studio)}${m.releaseDate ? '　发行：' + esc(m.releaseDate) : ''}</span>` : (m.releaseDate ? `<span>发行：${esc(m.releaseDate)}</span>` : '')}
          ${(m.genres && m.genres.length) ? `<div class="rel-tags" style="margin-top:2px">${m.genres.slice(0, 8).map((g) => `<i style="background:var(--panel-3);color:var(--text-dim)">${esc(g)}</i>`).join('')}</div>` : ''}
          <span>${Util.relTime(m.scrapedAt)}刮削</span>
        </div>
      </div>
      ${m.plot ? `<p class="plot" style="margin-top:10px">${esc(m.plot)}</p>` : ''}
      <div class="row" style="margin-top:10px">
        <button class="btn sm" id="pl-scrape">${icon('refresh')}重新刮削</button>
        ${m.link ? `<button class="btn sm ghost" id="pl-link">${icon('link')}查看来源</button>` : ''}
      </div>
    </div>`;
  }

  /** 加载刮削样张，渲染成「预览图」面板：点任意一张进大图浏览 */
  async function loadSamples(id) {
    const panel = document.getElementById('pl-shots-panel');
    if (!panel) return;
    let count = 0;
    try {
      const res = await API.samples(id);
      count = (res && res.count) || 0;
    } catch (e) { count = 0; }
    // 期间可能已经切到别的视频，异步回来就别乱改当前页面
    if (!document.getElementById('pl-shots-panel') || St.playerId !== id) return;
    const grid = document.getElementById('pl-shots-grid');
    const countEl = document.getElementById('pl-shots-count');
    const tip = document.getElementById('pl-shots-tip');
    if (!grid) return;

    if (!count) {
      // 已刮削但没样张：说清原因，避免让用户以为是功能坏了
      if (St.metaOf(id)) {
        grid.innerHTML = `<div class="shots-empty">${icon('info')}这个来源没提供预览图。早先刮削过的没有样张，点「重新刮削」可补抓一次（JavBus 详情页有样张）。</div>`;
        if (countEl) { countEl.textContent = ''; countEl.style.display = 'none'; }
        if (tip) tip.style.display = 'none';
        panel.style.display = '';
      } else {
        panel.style.display = 'none';
      }
      return;
    }

    if (countEl) { countEl.textContent = `${count} 张`; countEl.style.display = ''; }
    if (tip) tip.style.display = '';
    grid.innerHTML = Array.from({ length: count }, (_, i) => {
      const url = API.sampleUrl(id, i);
      return `<button type="button" class="shot" data-i="${i}" title="第 ${i + 1} 张 · 点击放大"><img src="${url}" decoding="async" alt="预览图 ${i + 1}" /><span class="shot-n">${i + 1}</span></button>`;
    }).join('');
    grid.querySelectorAll('.shot').forEach((btn) => {
      btn.addEventListener('click', () => openShots(id, count, Number(btn.dataset.i)));
    });
    panel.style.display = '';
  }

  /**
   * 大图浏览层：← → 翻页、Esc 关闭、点背景关闭、按钮在系统看图工具里打开原图。
   * 用 .overlay 这个类名，播放页的全局按键处理会自动让位（它检测到 .overlay 就不接管）。
   */
  function openShots(id, count, start) {
    let idx = Math.max(0, Math.min(count - 1, Number(start) || 0));
    const overlay = document.createElement('div');
    overlay.className = 'overlay lightbox';
    overlay.innerHTML = `
      <div class="lb-stage">
        <img class="lb-img" alt="" />
        <div class="lb-loading"><div class="spin"></div></div>
        <button type="button" class="lb-nav lb-prev" title="上一张（←）"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M15 5l-7 7 7 7"/></svg></button>
        <button type="button" class="lb-nav lb-next" title="下一张（→）"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M9 5l7 7-7 7"/></svg></button>
        <div class="lb-bar">
          <span class="lb-idx"></span>
          <a class="btn sm ghost lb-orig" target="_blank" rel="noreferrer">${icon('link')}原图</a>
          <button type="button" class="btn sm ghost lb-close">${icon('x')}关闭</button>
        </div>
      </div>`;
    document.getElementById('modal-root').appendChild(overlay);

    const img = overlay.querySelector('.lb-img');
    const loading = overlay.querySelector('.lb-loading');
    const idxEl = overlay.querySelector('.lb-idx');
    const prevBtn = overlay.querySelector('.lb-prev');
    const nextBtn = overlay.querySelector('.lb-next');

    const srcOf = (i) => API.sampleUrl(id, i);
    const paint = () => {
      const url = srcOf(idx);
      idxEl.textContent = `${idx + 1} / ${count}`;
      overlay.querySelector('.lb-orig').href = url;
      const single = count <= 1;
      prevBtn.style.display = single ? 'none' : '';
      nextBtn.style.display = single ? 'none' : '';
      loading.style.display = '';
      img.classList.remove('ready');
      img.onload = () => { loading.style.display = 'none'; img.classList.add('ready'); };
      img.onerror = () => { loading.style.display = 'none'; idxEl.textContent = `${idx + 1} / ${count} · 这张读不出来`; };
      img.src = url;
      // 预取前后各一张，翻页不空等
      [idx - 1, idx + 1].forEach((n) => {
        if (n >= 0 && n < count) { const p = new Image(); p.src = srcOf(n); }
      });
    };
    const step = (d) => { idx = (idx + d + count) % count; paint(); };

    function close() {
      document.removeEventListener('keydown', onKey, true);
      overlay.style.transition = 'opacity .14s';
      overlay.style.opacity = '0';
      setTimeout(() => overlay.remove(), 140);
    }
    function onKey(e) {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return; }
      if (e.key === 'ArrowLeft') { e.preventDefault(); e.stopPropagation(); step(-1); return; }
      if (e.key === 'ArrowRight') { e.preventDefault(); e.stopPropagation(); step(1); return; }
      // 大图开着时，别让播放页的快捷键（空格/音量/切集）抢到
      if ([' ', 'ArrowUp', 'ArrowDown', 'f', 'F', 'm', 'M', 's', 'S', 'j', 'J', 'k', 'K', 'l', 'L'].includes(e.key)) {
        e.stopPropagation();
      }
    }

    prevBtn.addEventListener('click', () => step(-1));
    nextBtn.addEventListener('click', () => step(1));
    overlay.querySelector('.lb-close').addEventListener('click', close);
    overlay.addEventListener('mousedown', (e) => { if (e.target === overlay || e.target.closest('.lb-stage') === null) close(); });
    img.addEventListener('click', () => step(1));
    document.addEventListener('keydown', onKey, true);
    paint();
  }

  function fileInfoHtml(v) {
    const p = v.probe && v.probe.ok ? v.probe : null;
    return `<div class="panel">
      <h4>${icon('info')}文件信息</h4>
      <dl class="kv">
        <dt>路径</dt><dd style="font-size:11.5px">${esc(v.path)}</dd>
        <dt>大小</dt><dd>${Util.fmtBytes(v.size)}</dd>
        <dt>时长</dt><dd>${p && p.duration ? Util.fmtDuration(p.duration) : '未知'}</dd>
        <dt>分辨率</dt><dd>${p && p.width ? `${p.width}×${p.height}` : '未知'}</dd>
        <dt>编码</dt><dd>${p ? [p.vcodec, p.acodec].filter(Boolean).join(' / ') || '未知' : '未知'}</dd>
        <dt>加入时间</dt><dd>${Util.fmtDate(v.addedAt)}</dd>
      </dl>
    </div>`;
  }

  /* ---------- 右侧「同标签视频」快速选片 ---------- */
  let relFilter = 'all';

  /**
   * 相似影片推荐 —— 分层排序：
   *   A 层：有共同「手动标签」的（用户自己录入的标签优先），共同标签越多越靠前；
   *   B 层：无共同标签，但刮削数据契合的：同演员 / 同片商 / 同系列（番号前缀），契合维度&数量越多越靠前；
   *   C 层：都没有时退化为同文件夹，保证列表不空。
   * 每部候选给出 why（匹配原因）供界面展示。
   */
  function relatedRows(v, filter, includeSelf) {
    const myTags = new Set(St.tagIdsOf(v.id));
    const myAct = new Set(St.facetNamesOf(v.id, 'actress').map((x) => x.toLowerCase()));
    const myStudio = new Set(St.facetNamesOf(v.id, 'studio').map((x) => x.toLowerCase()));
    const mySeries = new Set(St.facetNamesOf(v.id, 'series').map((x) => x.toLowerCase()));
    const all = St.rows().filter((r) => !r.v.missing && (includeSelf || r.v.id !== v.id));

    // 一遍扫完：先算层级与契合数，不合格的直接跳过 —— 省掉后面拼「匹配原因」的开销。
    // （换片 / 按 [ ] 切片都会重算一次，库里几百部时这段是播放页最重的同步计算。）
    const list = [];
    for (const r of all) {
      const sameFolder = r.v.folderId === v.folderId;
      // A 层依据：共同手动标签
      const shared = r.tagIds.filter((t) => myTags.has(t));
      // B 层依据：刮削数据契合（演员 / 片商 / 系列）
      const act = St.facetNamesOf(r.v.id, 'actress').filter((x) => myAct.has(x.toLowerCase()));
      const studio = St.facetNamesOf(r.v.id, 'studio').filter((x) => myStudio.has(x.toLowerCase()));
      const series = St.facetNamesOf(r.v.id, 'series').filter((x) => mySeries.has(x.toLowerCase()));
      const metaN = act.length + studio.length + series.length;
      const layer = shared.length ? 2 : (metaN ? 1 : 0);
      if (!layer && !sameFolder) continue;
      const why = [];
      for (const id of shared) { const t = St.tagById(id); if (t) why.push({ kind: 'tag', name: t.name, color: t.color || Util.colorFor(t.name) }); }
      for (const x of act) why.push({ kind: 'actress', name: x });
      for (const x of studio) why.push({ kind: 'studio', name: x });
      for (const x of series) why.push({ kind: 'series', name: x });
      list.push({ ...r, shared, act, studio, series, metaN, layer, why, sameFolder });
    }

    if (filter && filter !== 'all') {
      // 手动标签筛选：只保留真正带该标签的片子
      return list.filter((r) => r.tagIds.includes(filter)).sort(byRelevance);
    }
    return list.sort(byRelevance);
  }

  /** 排序权重：层级优先 → 共同标签数 → 刮削契合数 → 修改时间 → 标题 */
  function byRelevance(a, b) {
    return b.layer - a.layer
      || b.shared.length - a.shared.length
      || b.metaN - a.metaN
      || (b.v.mtime || 0) - (a.v.mtime || 0)
      || String(a.title).localeCompare(String(b.title), 'zh-CN');
  }

  function relatedHtml(v) {
    const tags = St.tagIdsOf(v.id).map((id) => St.tagById(id)).filter(Boolean);
    return `<div class="panel" id="pl-related">
      <h4>${icon('playlist')}相似视频<span class="rel-count" id="pl-rel-count"></span></h4>
      <div class="rel-legend">优先按你的标签匹配，其次按演员 / 片商 / 系列</div>
      ${tags.length ? `<div class="rel-chips" id="pl-rel-chips">
        <button data-relfilter="all" class="on">全部</button>
        ${tags.map((t) => `<button data-relfilter="${esc(t.id)}" style="--tc:${esc(t.color || Util.colorFor(t.name))}">${esc(t.name)}</button>`).join('')}
      </div>` : ''}
      <div class="rel-list" id="pl-rel-list"></div>
      <div class="rel-foot">
        <button class="btn sm ghost" id="pl-rel-prev" title="上一个（[）">${icon('arrowUp', 12)}上一个</button>
        <button class="btn sm ghost" id="pl-rel-next" title="下一个（]）">下一个${icon('arrowDown', 12)}</button>
      </div>
    </div>`;
  }

  function fillRelated(v, filter) {
    const list = document.getElementById('pl-rel-list');
    if (!list) return;
    const rows = relatedRows(v, filter);
    const count = document.getElementById('pl-rel-count');
    if (count) count.textContent = rows.length ? `${rows.length} 个` : '';
    if (!rows.length) {
      list.innerHTML = `<div class="rel-empty">还没有相似的影片。给视频打上标签，或补全演员 / 片商 / 系列信息后，同类影片会出现在这里。</div>`;
      return;
    }
    const WHY_LABEL = { actress: '演员', studio: '片商', series: '系列' };
    list.innerHTML = rows.map((r, i) => {
      const dur = r.duration ? Util.fmtDuration(r.duration) : '';
      const src = r.meta && r.meta.posterFile
        ? `/api/videos/${r.v.id}/poster`
        : `/api/videos/${r.v.id}/thumb?size=320`;
      // 匹配原因：手动标签用彩色 chip，刮削维度用带前缀的小标签
      const whyHtml = r.why.slice(0, 4).map((w) => {
        if (w.kind === 'tag') return `<i class="rel-why tag" style="--wc:${esc(w.color)}">${esc(w.name)}</i>`;
        return `<i class="rel-why meta ${w.kind}">${WHY_LABEL[w.kind]}·${esc(w.name)}</i>`;
      }).join('');
      return `<button class="rel" data-rel="${esc(r.v.id)}" title="${esc(r.v.fileName)}">
        <span class="rel-idx">${i + 1}</span>
        <img src="${src}" loading="lazy" alt="" onerror="this.classList.add('broken');this.removeAttribute('src')" />
        <span class="rel-main">
          <b>${esc(r.title)}</b>
          <span class="rel-sub">${dur || esc(r.v.fileName)}</span>
          ${whyHtml ? `<span class="rel-tags">${whyHtml}</span>` : ''}
        </span>
      </button>`;
    }).join('');
    list.querySelectorAll('[data-rel]').forEach((b) => {
      b.addEventListener('click', () => App.go('play/' + b.dataset.rel));
    });
  }

  /** 按当前筛选顺序切上一个 / 下一个（到尾部会绕回开头，像播放列表一样循环） */
  function jumpNeighbor(v, dir) {
    const rows = relatedRows(v, relFilter, true);
    if (rows.length <= 1) { UI.toast('没有可以切换的同标签视频'); return false; }
    const i = rows.findIndex((r) => r.v.id === v.id);
    const base = i < 0 ? 0 : i;
    const target = rows[(base + dir + rows.length) % rows.length];
    if (!target || target.v.id === v.id) return false;
    App.go('play/' + target.v.id);
    return true;
  }

  function bindRelated(v) {
    const chips = document.getElementById('pl-rel-chips');
    if (chips) {
      chips.querySelectorAll('[data-relfilter]').forEach((b) => b.addEventListener('click', () => {
        relFilter = b.dataset.relfilter;
        chips.querySelectorAll('[data-relfilter]').forEach((x) => x.classList.toggle('on', x === b));
        fillRelated(v, relFilter);
      }));
    }
    const prev = document.getElementById('pl-rel-prev');
    const next = document.getElementById('pl-rel-next');
    if (prev) prev.addEventListener('click', () => jumpNeighbor(v, -1));
    if (next) next.addEventListener('click', () => jumpNeighbor(v, 1));
    fillRelated(v, relFilter);
  }

  function render(id) {
    if (cleanup) { cleanup(); cleanup = null; }
    if (mse) { try { mse.destroy(); } catch (e) {} mse = null; }
    clearWatchdog();
    retriedOnce = false;
    playInfo = null;
    activeMode = '';
    triedFallback = false;
    const v = St.videoById(id);
    const el = document.getElementById('view');
    St.playerId = id;
    if (!v) {
      el.innerHTML = `<div class="empty">${icon('info')}<h3>视频不存在或已被移除</h3><button class="btn" onclick="App.go('library')">返回视频库</button></div>`;
      return;
    }
    // 换片子后，如果原来筛选的标签不属于新片，就回到「全部」
    if (relFilter !== 'all' && !St.tagIdsOf(v.id).includes(relFilter)) relFilter = 'all';
    const rows = St.rows().filter((r) => r.v.id === id);
    const r = rows[0];
    const needRemux = !['.mp4', '.m4v', '.webm', '.ogv', '.mov'].includes(v.ext);
    el.innerHTML = `
      <div class="page-head" style="margin-bottom:14px">
        <div class="row" style="align-items:flex-start;min-width:0">
          <button class="btn icon" id="pl-back" title="返回">${icon('arrowLeft')}</button>
          <div style="min-width:0">
            <h1 class="player-title">${esc(r ? r.title : v.fileName)}</h1>
            <div class="player-file">${esc(v.fileName)} · ${Util.fmtBytes(v.size)}</div>
          </div>
        </div>
        <div class="row" style="flex-wrap:wrap">
          <button class="btn sm" id="pl-modesel" title="手动指定播放方式（自动 / 直出 / 转封装 / 转码）">${icon('gear')}播放方式</button>
          <button class="btn sm" id="pl-openplayer" title="用本机其他播放器打开">${icon('play')}用播放器打开</button>
          <button class="btn sm" id="pl-tag-btn">${icon('tag')}标签</button>
          <button class="btn sm" id="pl-rename">${icon('edit')}重命名</button>
          <button class="btn sm" id="pl-move">${icon('move')}移动</button>
          <button class="btn sm" id="pl-open">${icon('external')}打开位置</button>
        </div>
      </div>
      <div class="player-wrap">
        <div class="player-main">
          <div class="stage" id="pl-stage">
            <div class="stage-box" id="pl-box">
              <video id="pl-video" controls autoplay playsinline poster="${r && r.meta && r.meta.posterFile ? `/api/videos/${v.id}/poster` : ''}"></video>
              <div class="stage-hud" id="pl-hud" style="display:none"></div>
              <div class="stage-msg" id="pl-msg" style="display:none"></div>
            </div>
            <div class="fs-dock" id="pl-fs-dock"></div>
          </div>
          <div class="seekbar" id="pl-seek">
            <span class="seek-time" id="pl-seek-now">0:00</span>
            <div class="seek-track" id="pl-seek-track">
              <div class="seek-buf" id="pl-seek-buf"></div>
              <div class="seek-fill" id="pl-seek-fill"></div>
              <div class="seek-knob" id="pl-seek-knob"></div>
            </div>
            <span class="seek-time dur" id="pl-seek-dur">--:--</span>
          </div>
          <div class="transport">
            <button class="btn sm" id="pl-back15" title="快退 15 秒（← 键，按住连续快退）">${icon('rewind', 14)}15 秒</button>
            <button class="btn sm" id="pl-playbtn" title="播放 / 暂停（空格）">${icon('pause', 14)}<span id="pl-playlabel">暂停</span></button>
            <button class="btn sm" id="pl-fwd15" title="快进 15 秒（→ 键，按住连续快进）">15 秒${icon('forward', 14)}</button>
            <button class="btn sm ghost" id="pl-fs" title="全屏（F）">${icon('expand', 14)}全屏</button>
            <div class="transport-gap"></div>
            <div class="vol-ctl" title="音量会自动记住，下次打开视频保持这个音量">
              <button class="btn sm ghost vol-mute" id="pl-mute" title="静音 / 取消静音（M）">${icon('volume', 14)}</button>
              <input type="range" id="pl-vol" min="0" max="100" step="1" value="50" aria-label="音量" />
              <span id="pl-vol-label">50%</span>
            </div>
            <div class="transport-time" id="pl-ttime">0:00 / --:--</div>
            <button class="btn sm ghost" id="pl-speed" title="播放速度（PotPlayer 风格）">1.0×</button>
            <button class="btn sm ghost" id="pl-shot" title="截图（S），存到存档目录">${icon('image', 14)}</button>
            <button class="btn sm ghost" id="pl-adjust-btn" title="画面调节：亮度 / 对比度 / 饱和度 / gamma">${icon('sun', 14)}</button>
          </div>
          <div class="player-tools" id="pl-tools" style="display:none">
            <div class="tool-block">
              <span class="tool-label">亮度</span>
              <input type="range" class="adj-range" data-adj="brightness" min="-100" max="100" step="1" value="0" />
              <span class="tool-val" data-adjval="brightness">0</span>
            </div>
            <div class="tool-block">
              <span class="tool-label">对比度</span>
              <input type="range" class="adj-range" data-adj="contrast" min="-100" max="100" step="1" value="0" />
              <span class="tool-val" data-adjval="contrast">0</span>
            </div>
            <div class="tool-block">
              <span class="tool-label">饱和度</span>
              <input type="range" class="adj-range" data-adj="saturation" min="-100" max="100" step="1" value="0" />
              <span class="tool-val" data-adjval="saturation">0</span>
            </div>
            <div class="tool-block">
              <span class="tool-label">Gamma</span>
              <input type="range" class="adj-range" data-adj="gamma" min="-100" max="100" step="1" value="0" />
              <span class="tool-val" data-adjval="gamma">0</span>
            </div>
            <button class="btn sm ghost" id="pl-adj-reset" title="恢复默认画面">重置画面</button>
          </div>
          <div class="modenote" id="pl-modenote" style="display:none"></div>
          <div class="row" style="justify-content:space-between;flex-wrap:wrap">
            <div class="row" id="pl-chips" style="flex-wrap:wrap;gap:6px">
              ${r && r.meta ? `<span class="badge scraped">${esc([r.meta.year, r.meta.rating ? '★' + r.meta.rating : ''].filter(Boolean).join(' · ') || '已刮削')}</span>` : '<span class="badge bucket">未刮削</span>'}
              ${v.missing ? '<span class="badge missing">源文件缺失</span>' : ''}
              <span class="badge" id="pl-mode" style="display:none"></span>
            </div>
            <div class="row" style="gap:6px">
              ${needRemux ? `<button class="btn sm" id="pl-cache" title="把整个视频转封装成 mp4 存在本地，之后不必实时转封装">${icon('database')}生成离线缓存</button>` : ''}
              <button class="btn sm ghost" id="pl-refresh-thumb">${icon('image')}刷新缩略图</button>
            </div>
          </div>
          <div class="panel" style="padding:12px 14px">
            <h4 style="margin-bottom:8px">${icon('tag')}标签与分类<span style="font-weight:400;color:var(--text-mute);font-size:11.5px;margin-left:6px">点击标签 / 女优 / 片商，筛出同类视频</span></h4>
            ${tagEditorHtml(v.id)}
            ${facetJumpHtml(v.id)}
            <p class="tag-tip">提示：点标签看同类视频，按住 <b>Ctrl / ⌘</b> 再点可多选；女优、片商来自刮削信息。</p>
          </div>
          <div class="panel shots-panel" id="pl-shots-panel" style="display:none">
            <h4>${icon('image')}预览图<span class="badge scraped" id="pl-shots-count" style="margin-left:6px"></span><span class="shots-hint" id="pl-shots-tip">点击任意一张放大浏览 · ← → 翻页 · Esc 关闭</span></h4>
            <div class="shots-grid" id="pl-shots-grid"></div>
          </div>
        </div>
        <aside class="player-side">
          ${launchHtml()}
          ${relatedHtml(v)}
          ${metaHtml(v.id)}
          ${fileInfoHtml(v)}
        </aside>
      </div>`;
    // ★ 关键顺序：mpv 适配器必须在 bind() 之前创建。
    //   否则 bind() 里的事件监听全绑到原生 <video> 上，mpv 实际在播，
    //   但界面上的进度条 / 时间 / 播放按钮状态永远不动（表现为"看起来没播"）。
    if (MPV_ON()) {
      if (mpvVideo) { try { mpvVideo.destroy(); } catch (e) {} }
      mpvVideo = window.MpvVideo.create();
    }
    bind(v);
    startPlayback(v);
    loadProbe(v);
  }

  /* ---------- 播放内核 ---------- */
  function stageMsg(html) {
    const msg = document.getElementById('pl-msg');
    if (!msg) return;
    if (!html) { msg.style.display = 'none'; msg.innerHTML = ''; return; }
    msg.style.display = 'grid';
    msg.innerHTML = `<div class="box">${html}</div>`;
  }

  function modeBadge(text, title) {
    const b = document.getElementById('pl-mode');
    if (!b) return;
    if (!text) { b.style.display = 'none'; return; }
    b.style.display = '';
    b.className = 'badge bucket';
    b.textContent = text;
    if (title) b.title = title;
  }

  /** 视频下方的提示条：兼容模式、手动模式等都用它说清楚 */
  function modeNote(html, kind) {
    const n = document.getElementById('pl-modenote');
    if (!n) return;
    if (!html) { n.style.display = 'none'; n.innerHTML = ''; return; }
    n.style.display = '';
    n.className = 'modenote' + (kind ? ' ' + kind : '');
    n.innerHTML = html;
  }

  const MODE_OPTIONS = [
    { id: 'auto', label: '实时转码（首选）', desc: '默认方案：统一转成 H.264 + AAC，有显卡自动硬编，播放最稳' },
    { id: 'copy', label: '转封装播放（可拖动）', desc: 'H.264 无损转封装，几乎不占 CPU' },
    { id: 'direct', label: '原文件直出', desc: '按 Range 直接喂原文件，仅 mp4/mov 有效' },
    { id: 'live', label: '兼容模式（整段推流）', desc: '无总时长、不可拖动，最后手段' },
  ];

  /** 打开「播放方式」选择菜单（mpv 模式下改为硬解模式选择） */
  function openModeMenu(v, anchor) {
    const r = anchor.getBoundingClientRect();
    const items = [];
    if (MPV_ON()) {
      // mpv 直接读原文件，无需转码方案；这里给出 PotPlayer 风格的解码方式切换
      const HWDECS = [
        { id: 'd3d11va', label: 'D3D11 硬解（推荐）', desc: 'Windows 通用硬解，低功耗' },
        { id: 'nvenc', label: 'NVIDIA 硬解', desc: 'N 卡专用解码' },
        { id: 'no', label: '纯软件解码', desc: '兼容性最好，CPU 占用高' },
      ];
      const cur = St.settings.mpvHwdec || 'd3d11va';
      items.push({ head: '解码方式（mpv 内核）' });
      HWDECS.forEach((h) => {
        items.push({
          label: (h.id === cur ? '● ' : '○ ') + h.label,
          icon: 'gear',
          onClick: async () => {
            try {
              const res = mpvVideo ? await mpvVideo.setHwdec(h.id) : await window.Mpv.hwdec(h.id);
              St.saveSettings({ mpvHwdec: h.id });
              UI.toast('已切换为' + h.label + (res && res.ok !== false ? '' : '（部分影片需重新打开生效）'), 'ok');
            } catch (e) { UI.toast('切换失败：' + (e.message || e), 'error'); }
          },
        });
      });
      items.push({ sep: true });
      items.push({ label: '截图（S）', icon: 'image', onClick: takeScreenshot });
      items.push({ label: '画面调节', icon: 'sun', onClick: () => toggleTools(true) });
    } else {
      const cur = St.getPlayForce(v.id);
      MODE_OPTIONS.forEach((m) => items.push({
        label: (m.id === cur ? '● ' : '○ ') + m.label,
        icon: m.id === 'auto' ? 'sparkles' : 'play',
        onClick: () => {
          St.setPlayForce(v.id, m.id);
          UI.toast(m.id === 'auto' ? '已恢复默认「实时转码」' : '已切换为「' + m.label + '」，正在重新加载', 'ok');
          startPlayback(v);
        },
      }));
    }
    items.push({ sep: true });
    items.push({ label: '用其他播放器打开…', icon: 'external', onClick: () => openWithPlayer(v.id) });
    UI.contextMenu(r.left, r.bottom + 6, items);
  }

  function startPlayback(v) {
    const realVideo = document.getElementById('pl-video');
    if (!realVideo) return;
    activeMode = '';
    triedFallback = false;
    modeNote('');
    stageMsg(`<div class="spin"></div><div>正在准备播放…</div>`);
    clearWatchdog();

    // 桌面版：直接用 mpv 内核（硬解，不再走 ffmpeg 分段转码）
    if (MPV_ON()) {
      // 画布对齐到 .stage-box（纯画面区域）：全屏时底部要让出控制条的位置
      const stage = document.getElementById('pl-box') || document.getElementById('pl-stage');
      realVideo.style.visibility = 'hidden';
      // 复用 render() 里已创建好的适配器（UI 事件已绑在它上面），只重新挂载新文件
      if (!mpvVideo) mpvVideo = window.MpvVideo.create();
      activeMode = 'mpv';
      modeBadge('mpv 硬解', '由 mpv 播放器内核直接解码，不占用浏览器资源');
      curSpeed = savedSpeed();
      paintSpeed();
      // mpv 进程异常退出（参数不兼容、解码器缺失等）时给出可见提示，而不是只留一块黑屏
      mpvVideo.addEventListener('error', (p) => {
        const msg = (p && (p.message || (p.err || '').slice(-200))) || '播放内核异常退出';
        modeNote(`mpv 异常：${esc(String(msg))}`, 'warn');
      });
      mpvVideo.mount(stage, v.path, {
        volume: savedVolume(),
        muted: !!(St.settings && St.settings.muted),
        speed: curSpeed,
        hwdec: (St.settings && St.settings.mpvHwdec) || 'd3d11va',
        videoAdjust: savedVideoAdjust(),
      }).then(() => {
        stageMsg(null);
        // 不再因为播放就把 v.isNew 改成 false：本机开启了「新片置顶」，
        // 一改就会让这张卡片在返回视频库时从原位掉走，滚动位置虽然记住了，
        // 却找不到刚才那个视频。NEW 只在用户主动「标记为已看」时清除。
      }).catch((e) => {
        stageMsg(null);
        modeNote(`mpv 启动失败：${esc((e && e.message) || e)}`, 'warn');
      });
      return;
    }

    const video = realVideo;
    const force = St.getPlayForce(v.id);
    API.playInfo(v.id, force)
      .then((info) => {
        if (!video.isConnected || St.playerId !== v.id) return;
        playInfo = info;
        if (info.mode === 'direct') startDirect(v, video, info);
        else if (info.mode === 'mse-copy' || info.mode === 'mse-transcode') {
          startMse(v, video, info, info.mode, info.mime, info.segUrl, '');
        } else startPipe(v, video, info.reason || '');
        armWatchdog(v, video);
      })
      .catch((e) => {
        if (!video.isConnected) return;
        stageMsg(null);
        modeNote(`${esc((e && e.message) || '读取播放信息失败')} <button class="btn sm" id="pl-note-retry">重试</button>`, 'warn');
        bindNoteRetry(v);
        startPipe(v, video, '');
        armWatchdog(v, video);
      });
  }

  /* ---------- 兜底看门狗：15 秒还没有任何数据就自动换方案（只自动重试一次） ---------- */
  let watchdog = null;
  let retriedOnce = false;
  function clearWatchdog() { if (watchdog) { clearTimeout(watchdog); watchdog = null; } }
  function armWatchdog(v, video) {
    clearWatchdog();
    watchdog = setTimeout(() => {
      watchdog = null;
      if (!video.isConnected) return;
      if (video.readyState >= 2) return;
      if (video.buffered && video.buffered.length > 0) return; // 已经有数据在缓冲，只是慢
      if (document.hidden) return;  // 后台窗口会推迟加载，不能当作失败
      const force = St.getPlayForce(v.id);
      if (!retriedOnce && force !== 'copy' && force !== 'transcode') {
        retriedOnce = true;
        // 注意：HEVC 之类的文件在 forcePlan 里会把 copy 自动升级为 transcode
        St.setPlayForce(v.id, 'copy');
        UI.toast('播放没有响应，已改为转封装重试', 'warn');
        startPlayback(v);
      } else {
        stageMsg(null);
        modeNote('当前方式 15 秒内没有解出画面。可以换个播放方式，或用本机播放器打开。'
          + ' <button class="btn sm" id="pl-note-retry">重试</button>'
          + ' <button class="btn sm" id="pl-note-player">用播放器打开</button>', 'warn');
        bindNoteRetry(v);
      }
    }, 15000);
  }

  function bindNoteRetry(v) {
    const a = document.getElementById('pl-note-retry');
    if (a) a.addEventListener('click', () => startPlayback(v));
    const b = document.getElementById('pl-note-player');
    if (b) b.addEventListener('click', () => openWithPlayer(v.id));
  }

  /** 原文件直出（Range），浏览器解析失败时自动改用转封装分段 */
  function startDirect(v, video, info) {
    activeMode = 'direct';
    modeBadge(info.cached ? '离线缓存' : '', info.cached ? '正在播放本地转封装缓存，可随意拖动' : '');
    video.src = info.streamUrl;
    video.play().catch(() => {});
    const t0 = Date.now();
    const ok = () => { clearTimeout(timer); stageMsg(null); };
    const timer = setTimeout(() => {
      if (video.readyState === 0) fallbackFromDirect(v, video, '这个文件的容器结构浏览器解析不了');
    }, 5000);
    // 已经收到数据却解析不出时长 → 容器有问题，尽快切换
    video.addEventListener('suspend', () => {
      if (video.readyState === 0 && Date.now() - t0 > 2200) {
        clearTimeout(timer);
        fallbackFromDirect(v, video, '这个文件的容器结构浏览器解析不了');
      }
    }, { once: true });
    video.addEventListener('loadedmetadata', ok, { once: true });
    video.addEventListener('error', () => {
      clearTimeout(timer);
      fallbackFromDirect(v, video, '浏览器无法直接解析该文件');
    }, { once: true });
  }

  function fallbackFromDirect(v, video, why) {
    if (triedFallback) { showPlayError(v); return; }
    triedFallback = true;
    const fb = playInfo && playInfo.fallback;
    if (fb && MsePlayer.isSupported(fb.mime)) {
      stageMsg(`<div class="spin"></div><div>正在改为转封装播放…</div>`);
      startMse(v, video, playInfo, fb.mode, fb.mime, fb.segUrl, why + '，已自动改为转封装播放');
    } else {
      startPipe(v, video, why);
    }
  }

  /** MSE 分段播放：总时长取自 ffprobe，可任意拖动 */
  function startMse(v, video, info, mode, mime, segUrl, note) {
    if (!MsePlayer.isSupported(mime)) { startPipe(v, video, '当前浏览器不支持该编码的分段播放'); return; }
    // 页面重绘可能让 startMse 被调用两次；旧内核不销毁会继续抢分段请求，导致播放一卡一卡
    if (mse) { try { mse.destroy(); } catch (e) {} mse = null; }
    activeMode = 'mse';
    stageMsg(`<div class="spin"></div><div>正在准备播放…</div>`);
    mse = MsePlayer.mount(video, {
      duration: info.duration,
      mime,
      segUrl,
      // 预缓冲与分段长度来自设置页「解码与缓冲」，硬件编码时可以用更大的段
      bufferAhead: info.bufferAhead || (St.settings && St.settings.bufferAhead) || 60,
      segDur: info.segDur || (St.settings && St.settings.segDur) || 20,
      onError: (msg) => {
        if (activeMode !== 'mse') return;
        // 页面在后台/被遮挡时浏览器会推迟媒体加载，不代表文件有问题 → 等页面可见再重来
        if (document.hidden) {
          modeNote('窗口在后台，浏览器暂缓了视频加载。切回窗口后会自动继续播放。', 'warn');
          const onVis = () => {
            document.removeEventListener('visibilitychange', onVis);
            if (document.visibilityState === 'visible' && St.playerId === v.id) startPlayback(v);
          };
          document.addEventListener('visibilitychange', onVis);
          return;
        }
        startPipe(v, video, '分段播放失败（' + msg + '），已回退兼容模式');
      },
    });
    video.play().catch(() => {});
    const ok = () => { stageMsg(null); };
    video.addEventListener('loadeddata', ok, { once: true });
    video.addEventListener('error', () => {
      if (activeMode !== 'mse') return;
      if (document.hidden) return; // 后台窗口的加载失败不算数
      startPipe(v, video, '播放出错，已回退兼容模式');
    }, { once: true });
    const hwNames = { h264_nvenc: 'NVIDIA 硬件编码', h264_qsv: 'Intel 核显编码', h264_amf: 'AMD 硬件编码' };
    const engine = hwNames[info.engine] || '';
    const hint = (note ? note + '。' : '') + (engine ? engine + '，' : '')
      + '总时长 ' + Util.fmtDuration(info.duration) + '，进度条可任意拖动';
    modeBadge(mode === 'mse-transcode' ? (engine ? '硬件转码' : '实时转码') : '转封装播放', hint);
    if (note) UI.toast(note, 'ok');
  }

  /** 兼容模式：整段推流（无总时长、不可拖动） */
  function startPipe(v, video, why) {
    activeMode = 'pipe';
    if (mse) { try { mse.destroy(); } catch (e) {} mse = null; }
    stageMsg(`<div class="spin"></div><div>正在准备播放…</div>`);
    video.src = (playInfo && playInfo.streamUrl) || `/api/videos/${v.id}/stream`;
    video.play().catch(() => {});
    video.addEventListener('loadeddata', () => stageMsg(null), { once: true });
    video.addEventListener('error', () => {
      if (activeMode === 'pipe') showPlayError(v);
    }, { once: true });
    modeBadge('兼容模式', '整段推流：没有总时长，进度条不可拖动');
    // 兼容模式是能力最弱的方案，必须明确告知，并提供一键换方案
    modeNote(`<b>兼容模式</b>：这个视频没能按分段方式解码，当前只有"已缓冲的几十秒"可播、进度条拖不动。`
      + `建议改用转封装，或用本机播放器打开。`
      + ` <button class="btn sm" id="pl-note-copy">改用转封装</button>`
      + ` <button class="btn sm" id="pl-note-player">用播放器打开</button>`, 'warn');
    const c1 = document.getElementById('pl-note-copy');
    if (c1) c1.addEventListener('click', () => {
      St.setPlayForce(v.id, 'copy');
      startPlayback(v);
    });
    const c2 = document.getElementById('pl-note-player');
    if (c2) c2.addEventListener('click', () => openWithPlayer(v.id));
    if (why) UI.toast(why, 'error');
  }

  function showPlayError(v) {
    const needCache = !['.mp4', '.m4v', '.webm', '.ogv', '.mov'].includes(v.ext);
    stageMsg(`${icon('info', 26)}
      <div>这个视频无法在浏览器中播放。</div>
      <div style="color:#93a0b5;font-size:12px;line-height:1.7">文件可能损坏，或编码（如 HEVC / AC3）浏览器不支持。可以用本机播放器打开，或先生成离线缓存再试。</div>
      <div class="row" style="justify-content:center;margin-top:6px">
        ${needCache ? `<button class="btn sm" id="pl-cache2">${icon('database')}生成离线缓存</button>` : ''}
        <button class="btn sm" id="pl-openplayer2">${icon('play')}用播放器打开</button>
      </div>`);
    const b2 = document.getElementById('pl-cache2');
    if (b2) b2.addEventListener('click', () => makeCache(v));
    const b3 = document.getElementById('pl-openplayer2');
    if (b3) b3.addEventListener('click', () => openWithPlayer(v.id, b3));
  }

  /* ---------- 快进快退：单击 15 秒，长按连续 ---------- */
  const SEEK_STEP = 15;      // 单击一次跳多少秒（方向键 / 屏幕按钮一致）
  const HOLD_DELAY = 380;    // 按住多久算「长按」
  const HOLD_TICK = 180;     // 长按时每前进 15 秒所需的毫秒数
  const HOLD_COMMIT = 400;   // 长按时真正落地的间隔（太小会让 ffmpeg 反复重启）
  const seekState = { active: false, repeating: false, dir: 1, target: 0, origin: 0, t0: 0, delta: 0, lastCommit: 0, holdTimer: null, tickTimer: null, hudTimer: null };
  let fsBound = false;   // fullscreenchange 只挂一次（每次进播放页都会重新 bind）
  let seekbarCtl = null; // 进度条控制器（每页重建）
  const FS_IDLE_MS = 2000;   // 全屏下无操作 2 秒后自动隐藏底部进度条 / 控制条
  let fsIdleTimer = null;
  let fsActivityBound = false;

  /* ---- 全屏控制条浮层（mpv 模式：主进程开的独立透明窗口 dock.html，压在 mpv 画面上） ---- */
  const FS_DOCK_H = 76;
  const FS_DOCK_BC = 'yq-fsdock';
  let fsDockBC = null;
  let fsDockNative = false;   // 当前全屏是否使用原生浮层（mpv 模式）
  let fsDockShown = false;    // 原生浮层窗口当前是否显示
  let fsDockIdle = true;      // 浮层是否已自动隐藏
  let fsDockH = FS_DOCK_H;    // 浮层窗口高度（弹出倍速/画面调节面板时变高）
  let fsDockPanel = '';       // 当前打开的面板 id（开着时不自动隐藏）
  let fsDockHideTimer = null; // 淡出后真正隐藏窗口的定时器
  let fsDockLastPush = 0;

  function videoEl() { return mpvVideo || document.getElementById('pl-video'); }

  function durationOf(video) {
    const d = Number(video && video.duration);
    if (Number.isFinite(d) && d > 0) return d;
    return (playInfo && playInfo.duration) || 0;
  }

  function applySeek(video, t) {
    if (mse) mse.seekTo(t);
    else { try { video.currentTime = t; } catch (e) {} }
  }

  function paintHud() {
    const hud = document.getElementById('pl-hud');
    if (!hud) return;
    const dur = durationOf(videoEl() || {});
    const delta = Math.abs(seekState.delta);
    hud.style.display = '';
    hud.className = 'stage-hud show ' + (seekState.dir > 0 ? 'fwd' : 'back');
    hud.innerHTML = `<span class="hud-ico">${seekState.dir > 0 ? '⏩' : '⏪'}</span>
      <span class="hud-main">${seekState.dir > 0 ? '快进' : '快退'} ${Util.fmtDuration(delta) || '0:00'}</span>
      <span class="hud-time">${Util.fmtDuration(seekState.target) || '0:00'}${dur ? ' / ' + Util.fmtDuration(dur) : ''}</span>`;
    clearTimeout(seekState.hudTimer);
  }

  function fadeHud() {
    clearTimeout(seekState.hudTimer);
    seekState.hudTimer = setTimeout(() => {
      const hud = document.getElementById('pl-hud');
      if (hud) { hud.className = 'stage-hud'; hud.style.display = 'none'; }
    }, 850);
  }

  function seekStep(video, repeating) {
    const dur = durationOf(video);
    let t;
    if (repeating) {
      // 目标位置按「按住经过的真实时间」算，而不是按定时器触发的次数累加：
      // 转码吃满主线程时 setInterval 会被浏览器节流，按次数累加会漏步（长按 2 秒只走 8 步）。
      const n = Math.floor((Date.now() - seekState.t0) / HOLD_TICK) + 1;
      t = seekState.origin + SEEK_STEP * n * seekState.dir;
    } else {
      t = (video.currentTime || 0) + SEEK_STEP * seekState.dir;
    }
    if (t < 0) t = 0;
    if (dur > 0) t = Math.min(t, Math.max(0, dur - 0.4));
    if (repeating && t === seekState.target) return;
    seekState.target = t;
    seekState.delta = t - seekState.origin;
    const now = Date.now();
    if (!repeating || now - seekState.lastCommit >= HOLD_COMMIT) {
      seekState.lastCommit = now;
      applySeek(video, t);
    }
    paintHud();
  }

  function seekStart(dir) {
    const video = videoEl();
    if (!video || seekState.active) return;
    seekState.active = true;
    seekState.repeating = false;
    seekState.dir = dir;
    seekState.delta = 0;
    seekState.target = video.currentTime || 0;
    seekState.origin = seekState.target;
    seekState.lastCommit = 0;
    seekStep(video, false);
    clearTimeout(seekState.holdTimer);
    seekState.holdTimer = setTimeout(() => {
      if (!seekState.active) return;
      seekState.repeating = true;
      seekState.t0 = Date.now();      // 从「开始连发」这一刻起算真实经过的时间
      clearInterval(seekState.tickTimer);
      seekState.tickTimer = setInterval(() => {
        const v2 = videoEl();
        if (!v2) { seekEnd(); return; }
        seekStep(v2, true);
      }, HOLD_TICK);
    }, HOLD_DELAY);
  }

  function seekEnd() {
    if (!seekState.active) return;
    seekState.active = false;
    seekState.repeating = false;
    clearTimeout(seekState.holdTimer);
    clearInterval(seekState.tickTimer);
    const video = videoEl();
    if (video) {
      // 放手时一定要落到「最后一次累加的目标」上：
      // 长按期间真正取流是节流的，最后一次步进可能还没落地，漏掉就会退回几十秒前。
      const t = seekState.target;
      if (Number.isFinite(t) && Math.abs((video.currentTime || 0) - t) > 0.4) applySeek(video, t);
    }
    fadeHud();
  }

  function togglePlay(video) {
    if (video.paused) video.play().catch(() => {}); else video.pause();
  }

  function setVolume(video, delta) {
    const v = Util.clamp(Number(video.volume || 0) + delta, 0, 1);
    video.volume = v;
    if (v > 0) video.muted = false; else video.muted = true;
    UI.toast(`音量 ${Math.round(v * 100)}%`, null, 1100);
  }

  function paintFsButton() {
    const btn = document.getElementById('pl-fs');
    if (!btn) return;
    const on = !!document.fullscreenElement;
    btn.innerHTML = on ? `${icon('shrink', 14)}退出全屏` : `${icon('expand', 14)}全屏`;
    btn.title = on ? '退出全屏（Esc / 双击画面）' : '全屏（F）';
  }

  /**
   * 全屏控制条（画面铺满整屏，控制条是浮在画面底部的浮层，2 秒无操作自动隐藏）：
   * - 网页视频（浏览器回退播放）：把「进度条 + 控制条」搬进 .stage 底部的 .fs-dock DOM 浮层，
   *   它叠在 <video> 上方，退出全屏再搬回原位。
   * - mpv 原生画面（桌面版）：mpv 是原生子窗口、永远盖在网页 DOM 之上，DOM 浮层压不住它，
   *   所以控制条由主进程开的独立透明浮层窗口（dock.html）绘制。主窗口这边只负责告诉它
   *   显示/隐藏、位置尺寸、播放状态；浮层窗口里的操作经 BroadcastChannel 发回来执行。
   *   这样画面区始终是整屏（不再给控制条留空），不会出现左右黑边，也不会忽宽忽窄。
   */
  function fsActiveStage() {
    const stage = document.getElementById('pl-stage');
    if (!stage) return null;
    const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
    if (!fsEl) return null;
    if (fsEl === stage || (fsEl.contains && fsEl.contains(stage))) return stage;
    return null;
  }

  function kickMpvRect() {
    try { window.dispatchEvent(new Event('mpv-rect-sync')); } catch (e) {}
  }

  function fsNativeDock() {
    return MPV_ON() && !!(window.Mpv && typeof window.Mpv.dock === 'function');
  }

  function dockBC() {
    if (!fsDockBC) {
      try {
        fsDockBC = new BroadcastChannel(FS_DOCK_BC);
        fsDockBC.onmessage = onDockMsg;
      } catch (e) { fsDockBC = null; }
    }
    return fsDockBC;
  }
  function dockPost(m) {
    const bc = dockBC();
    if (bc) { try { bc.postMessage(m); } catch (e) {} }
  }

  function dockSnapshot(vis) {
    const v = videoEl();
    return {
      type: 'state',
      vis: !!vis,
      t: v ? Number(v.currentTime) || 0 : 0,
      d: v ? (durationOf(v) || 0) : 0,
      paused: v ? !!v.paused : true,
      vol: v ? Number(v.volume) || 0 : 0.5,
      muted: v ? !!v.muted : false,
      speed: curSpeed,
      adjust: savedVideoAdjust(),
    };
  }
  /** 把当前播放状态推给浮层窗口（默认 100ms 节流；切换显示/隐藏等关键状态用 force） */
  function pushDockState(force) {
    if (!fsDockNative) return;
    if (fsDockIdle && !force) return;   // 浮层已隐藏时不必刷新时间
    const now = Date.now();
    if (!force && now - fsDockLastPush < 100) return;
    fsDockLastPush = now;
    dockPost(dockSnapshot(!fsDockIdle));
  }

  /** 显示/隐藏/定位原生浮层窗口：rect 相对主窗口客户区，高度取整屏底部 76px（或含弹出面板）
   *  passive=true（仅 hide 时用）：空闲收起 —— 窗口保留显示、只切鼠标透传，避免 Windows 下
   *  非聚焦子窗口 hide 再 show 后 mousedown/pointerdown 被吞（进度条拖不动的根因，详见 mpv-host.js）。 */
  function sendDockWindow(show, passive) {
    if (!window.Mpv || typeof window.Mpv.dock !== 'function') return;
    if (!show) { window.Mpv.dock({ show: false, passive: !!passive }).catch(() => {}); return; }
    const stage = document.getElementById('pl-stage');
    if (!stage) return;
    const r = stage.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const h = Math.max(FS_DOCK_H, Math.round(fsDockH));
    window.Mpv.dock({ show: true, rect: { x: r.left, y: r.top + r.height - h, width: r.width, height: h } }).catch(() => {});
  }

  /** 退出全屏 / 离开播放页：立刻收起原生浮层并复位状态 */
  function hideNativeDockNow() {
    clearTimeout(fsDockHideTimer);
    fsDockHideTimer = null;
    fsDockPanel = '';
    fsDockH = FS_DOCK_H;
    fsDockIdle = true;
    fsDockShown = false;
    fsDockNative = false;
    // 让浮层页面也把弹出面板收起来，下次进全屏从干净状态开始
    dockPost({ type: 'closePanel' });
    if (window.Mpv && typeof window.Mpv.dock === 'function') window.Mpv.dock({ show: false }).catch(() => {});
  }

  function hideFsDock() {
    const stage = fsActiveStage();
    if (!stage) return;
    if (stage.classList.contains('dock-idle')) return;
    stage.classList.add('dock-idle');
    if (fsDockNative) {
      fsDockIdle = true;
      pushDockState(true);   // 浮层先淡出（CSS 过渡 .16s），随后真正隐藏窗口，鼠标点击重新落回画面
      clearTimeout(fsDockHideTimer);
      fsDockHideTimer = setTimeout(() => {
        fsDockHideTimer = null;
        if (fsDockIdle && !fsDockPanel) { fsDockShown = false; sendDockWindow(false, true); }
      }, 200);
    }
  }

  /** 全屏时重新显示底部进度条，并重置 2 秒无操作计时 */
  function wakeFsDock() {
    clearTimeout(fsIdleTimer);
    fsIdleTimer = null;
    const stage = document.getElementById('pl-stage');
    if (!stage) return;
    if (!fsActiveStage()) { stage.classList.remove('dock-idle'); return; }
    const wasIdle = stage.classList.contains('dock-idle');
    if (wasIdle) stage.classList.remove('dock-idle');
    if (fsDockNative) {
      clearTimeout(fsDockHideTimer);
      fsDockHideTimer = null;
      const needVis = fsDockIdle || wasIdle || !fsDockShown;
      fsDockIdle = false;
      if (!fsDockShown) { fsDockShown = true; sendDockWindow(true); }
      if (needVis) pushDockState(true);
    }
    if (!fsDockPanel) fsIdleTimer = setTimeout(hideFsDock, FS_IDLE_MS);
  }

  /** 浮层窗口发回来的操作：转成对播放器的调用 */
  function handleDockCmd(m) {
    const video = videoEl();
    if (!video) return;
    switch (m.action) {
      case 'toggle': togglePlay(video); break;
      case 'seekHold':
        if (m.on) seekStart(m.dir < 0 ? -1 : 1); else seekEnd();
        break;
      case 'seek': applySeek(video, Number(m.t) || 0); break;
      case 'mute':
        if (video.muted || video.volume === 0) {
          video.muted = false;
          if (video.volume === 0) video.volume = savedVolume() || 0.5;
        } else video.muted = true;
        paintVolume(video);
        pushDockState(true);
        break;
      case 'volume': {
        const pct = Util.clamp(Number(m.v) || 0, 0, 100);
        video.volume = pct / 100;
        if (pct > 0) video.muted = false;
        paintVolume(video);
        pushDockState(true);
        break;
      }
      case 'speed': applySpeed(Number(m.rate) || 1, true); pushDockState(true); break;
      case 'shot': takeScreenshot(); break;
      case 'adjust': {
        const adj = savedVideoAdjust();
        if (m.key && adj[m.key] != null) adj[m.key] = Util.clamp(Number(m.val) || 0, -100, 100);
        applyVideoAdjust(adj, true);
        pushDockState(true);
        break;
      }
      case 'adjustReset':
        applyVideoAdjust({ brightness: 0, contrast: 0, saturation: 0, gamma: 0 }, true);
        pushDockState(true);
        break;
      case 'exitfs':
        if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
        break;
      default: break;
    }
  }

  function onDockMsg(e) {
    const m = (e && e.data) || {};
    if (!fsDockNative) return;
    if (m.type === 'hello') { pushDockState(true); return; }
    if (m.type === 'activity') { wakeFsDock(); return; }
    if (m.type === 'panel') {
      fsDockPanel = m.id || '';
      if (fsDockPanel) { clearTimeout(fsIdleTimer); fsIdleTimer = null; }
      else wakeFsDock();
      return;
    }
    if (m.type === 'h') {
      const h = Math.max(FS_DOCK_H, Math.round(Number(m.h) || FS_DOCK_H));
      if (h !== fsDockH) {
        fsDockH = h;
        if (fsDockShown) sendDockWindow(true);
      }
      return;
    }
    if (m.type === 'cmd') handleDockCmd(m);
  }

  function bindFsActivity() {
    if (fsActivityBound) return;
    fsActivityBound = true;
    // 鼠标一动就是几十上百个事件，每个都去 clearTimeout / setTimeout 纯属浪费；
    // 合并成最多每 16ms 一次，非全屏时更是直接短路（fullscreenElement 为空就不必做任何事）。
    // 用定时器而不是 rAF：窗口被遮挡 / 最小化时 rAF 可能不触发，定时器一定跑。
    let wakeTimer = 0;
    const wake = () => {
      if (wakeTimer || !document.fullscreenElement) return;
      wakeTimer = setTimeout(() => {
        wakeTimer = 0;
        if (St.playerId == null) return;
        if (!fsActiveStage()) return;
        wakeFsDock();
      }, 16);
    };
    ['mousemove', 'pointermove', 'mousedown', 'pointerdown', 'wheel', 'keydown', 'touchstart'].forEach((n) => {
      document.addEventListener(n, wake, { capture: true, passive: true });
    });
  }

  function syncFsDock() {
    const stage = document.getElementById('pl-stage');
    const dock = document.getElementById('pl-fs-dock');
    const tools = document.getElementById('pl-tools');
    const seek = document.getElementById('pl-seek');
    const transport = document.querySelector('.transport');
    if (!stage || !dock || !seek || !transport) return;
    const fsEl = document.fullscreenElement;
    const isFs = !!fsEl && (fsEl === stage || (fsEl.contains && fsEl.contains(stage)));
    if (isFs) {
      stage.classList.add('is-fs');
      if (fsNativeDock()) {
        // mpv 原生画面：控制条交给独立浮层窗口（dock.html），主页面里的控制条不搬进 DOM dock
        fsDockNative = true;
        return;
      }
      fsDockNative = false;
      if (transport.parentNode !== dock) {
        dock.appendChild(seek);
        dock.appendChild(transport);
      }
    } else {
      stage.classList.remove('dock-idle');
      const main = stage.parentNode;
      if (transport.parentNode === dock && main) {
        if (tools && tools.parentNode === main) {
          main.insertBefore(seek, tools);
          main.insertBefore(transport, tools);
        } else {
          main.appendChild(seek);
          main.appendChild(transport);
        }
      }
      stage.classList.remove('is-fs');
      fsDockNative = false;
    }
  }

  /**
   * 全屏统一走 .stage 容器：这样 HUD（快进提示）在全屏下也能显示。
   * 浏览器控制条上的全屏按钮只能让 <video> 元素全屏，两种状态都要在 CSS 里铺满整屏，
   * 否则 .stage video 上的 max-height 会让画面只占屏幕中间一条。
   */
  function toggleFullscreen(video) {
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
      return;
    }
    const stage = document.getElementById('pl-stage');
    const fallback = video || document.getElementById('pl-video');
    const enter = (el) => (el && el.requestFullscreen ? el.requestFullscreen() : Promise.reject(new Error('unsupported')));
    enter(stage)
      .then(() => paintFsButton())
      .catch(() => {
        // 容器全屏被拒（少见）时退回视频元素全屏
        enter(fallback).then(() => paintFsButton()).catch(() => {
          UI.toast('这个页面不允许全屏，可能是浏览器策略限制', null, 1800);
        });
      });
  }

  /**
   * 键盘处理必须放在捕获阶段并阻止继续传播：
   * 视频元素获得焦点后，Chromium 自带的控制条也会响应方向键（一次跳很远），
   * 不拦住就会和我们的 15 秒叠加，出现「按一下就跳两分多钟」。
   */
  function handlePlayerKey(e) {
    if (St.playerId == null) return false;
    const t = e.target;
    const tag = (t && t.tagName) || '';
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(tag) || (t && t.isContentEditable)) return false;
    if (document.querySelector('.overlay') || document.querySelector('.ctx')) return false;
    const video = videoEl();
    if (!video) return false;
    const k = e.key;
    if (k === 'ArrowLeft' || k === 'j' || k === 'J') { if (!e.repeat) seekStart(-1); return true; }
    if (k === 'ArrowRight' || k === 'l' || k === 'L') { if (!e.repeat) seekStart(1); return true; }
    if (k === ' ' || k === 'k' || k === 'K') { togglePlay(video); return true; }
    if (k === 'ArrowUp') { setVolume(video, 0.05); return true; }
    if (k === 'ArrowDown') { setVolume(video, -0.05); return true; }
    if (k === 'f' || k === 'F') { toggleFullscreen(video); return true; }
    if (k === 'm' || k === 'M') { video.muted = !video.muted; return true; }
    if (k === 's' || k === 'S') { takeScreenshot(); return true; }
    if (k === '[' || k === ']') {
      const v = St.videoById(St.playerId);
      if (v) { jumpNeighbor(v, k === ']' ? 1 : -1); return true; }
    }
    // 倍速：- / +（PotPlayer 里也是减号放慢、等号加快）
    if (k === '-' || k === '_' || k === '=' || k === '+') {
      if (!MPV_ON()) return false;
      const idx = SPEEDS.findIndex((s) => Math.abs(s - curSpeed) < 0.001);
      const next = Util.clamp((idx < 0 ? SPEEDS.indexOf(1) : idx) + (k === '=' || k === '+' ? 1 : -1), 0, SPEEDS.length - 1);
      const rate = SPEEDS[next];
      applySpeed(rate, true);
      UI.toast('播放速度 ' + rate + '×', null, 900);
      return true;
    }
    // 画面调节复位：0
    if (k === '0' && MPV_ON()) {
      applyVideoAdjust({ brightness: 0, contrast: 0, saturation: 0, gamma: 0 }, true);
      UI.toast('画面已恢复默认', null, 900);
      return true;
    }
    return false;
  }

  function onPlayerKeyDown(e) {
    if (handlePlayerKey(e)) { e.preventDefault(); e.stopPropagation(); }
  }

  function onPlayerKeyUp(e) {
    if (!['ArrowLeft', 'ArrowRight', 'j', 'J', 'l', 'L'].includes(e.key)) return;
    if (St.playerId == null) return;
    const t = e.target;
    const tag = (t && t.tagName) || '';
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(tag) || (t && t.isContentEditable)) return;
    seekEnd();
    e.preventDefault();
    e.stopPropagation();
  }

  /** 按钮按住即连续，松开停止 */
  function bindHoldButton(btn, dir) {
    if (!btn) return;
    let pressed = false;
    const down = (e) => {
      if (e.button !== undefined && e.button !== 0) return;
      e.preventDefault();
      if (pressed) return;
      pressed = true;
      seekStart(dir);
    };
    const up = () => { if (!pressed) return; pressed = false; seekEnd(); };
    btn.addEventListener('mousedown', down);
    btn.addEventListener('mouseup', up);
    btn.addEventListener('mouseleave', up);
    btn.addEventListener('touchstart', down, { passive: false });
    btn.addEventListener('touchend', up);
    btn.addEventListener('click', (e) => e.preventDefault());
  }

  /**
   * 进度条：显示当前位置、拖动/点击跳转。
   * mpv 模式下原生 <video controls> 被隐藏，所以这条进度条是唯一的拖动入口。
   */
  function bindSeekbar(video) {
    const bar = document.getElementById('pl-seek');
    const track = document.getElementById('pl-seek-track');
    const fill = document.getElementById('pl-seek-fill');
    const bufEl = document.getElementById('pl-seek-buf');
    const knob = document.getElementById('pl-seek-knob');
    const nowEl = document.getElementById('pl-seek-now');
    const durEl = document.getElementById('pl-seek-dur');
    if (!bar || !track || !fill) return null;

    let dragging = false;
    let previewing = false;   // 鼠标悬停预览中：左侧时间显示目标时间，不被自动刷新覆盖
    let pendingT = null;      // 拖动中还没落地的目标（mpv 连续 seek 要节流）
    let lastCommit = 0;
    let ticker = null;
    const THROTTLE = 90;      // ms，拖动过程中最多每 90ms 发一次 seek

    const durOf = () => durationOf(video) || 0;
    function ratioAt(clientX) {
      const r = track.getBoundingClientRect();
      return Util.clamp((clientX - r.left) / Math.max(1, r.width), 0, 1);
    }

    /* mpv 的 time-pos 报得很勤，播放时一秒能触发十几次 paint。
     * 每次都写 style / textContent 会不停触发样式重算，所以记下上次真正写进 DOM 的值，
     * 值没变就不碰 DOM；事件触发的重绘再用一个 rAF 合并成「一帧最多一次」。 */
    const last = { w: '', now: '', dur: '', buf: '', empty: null };
    const setBar = (w) => {
      if (w === last.w) return;
      last.w = w;
      fill.style.width = w;
      if (knob) knob.style.left = w;
    };
    const setNow = (txt) => {
      if (!nowEl || txt === last.now) return;
      last.now = txt;
      nowEl.textContent = txt;
    };

    function paint() {
      const d = durOf();
      const t = Number(video.currentTime) || 0;
      const p = d > 0 ? Util.clamp(t / d, 0, 1) : 0;
      setBar((p * 100).toFixed(2) + '%');
      if (!previewing) setNow(Util.fmtDuration(t) || '0:00');
      const durTxt = d > 0 ? (Util.fmtDuration(d) || '--:--') : '--:--';
      if (durTxt !== last.dur) { last.dur = durTxt; if (durEl) durEl.textContent = durTxt; }
      const empty = !(d > 0);
      if (empty !== last.empty) { last.empty = empty; bar.classList.toggle('is-empty', empty); }
      // 缓冲条（mpv 没有 buffered，就隐藏）
      if (bufEl) {
        const b = video.buffered;
        let bw = '0%';
        if (b && b.length) {
          try { bw = (Util.clamp(b.end(b.length - 1) / Math.max(1, d), 0, 1) * 100).toFixed(2) + '%'; }
          catch (_) { bw = '0%'; }
        }
        if (bw !== last.buf) { last.buf = bw; bufEl.style.width = bw; }
      }
      return d;
    }
    function commit(t) { applySeek(video, t); }
    function seekTo(clientX, force) {
      const d = durOf();
      if (!(d > 0)) return 0;
      const ratio = ratioAt(clientX);
      const t = Util.clamp(ratio * d, 0, Math.max(0, d - 0.15));
      // 界面先跟手，再按节流落地
      setBar((ratio * 100).toFixed(2) + '%');
      setNow(Util.fmtDuration(t) || '0:00');
      pendingT = t;
      const now = Date.now();
      if (force || now - lastCommit >= THROTTLE) { lastCommit = now; pendingT = null; commit(t); }
      return t;
    }

    const onDown = (e) => {
      if (e.button !== undefined && e.button !== 0) return;
      e.preventDefault();
      dragging = true;
      previewing = false;
      bar.classList.add('is-drag');
      try { track.setPointerCapture(e.pointerId); } catch (_) {}
      seekTo(e.clientX, true);
    };
    const onMove = (e) => {
      if (dragging) { e.preventDefault(); seekTo(e.clientX, false); return; }
      // 未按下时把预览时间显示在左侧，进度条不跳动，鼠标移开即恢复
      const d = durOf();
      if (!(d > 0)) return;
      bar.classList.add('is-preview');
      previewing = true;
      setNow(Util.fmtDuration(ratioAt(e.clientX) * d) || '0:00');
    };
    const onUp = (e) => {
      if (!dragging) return;
      dragging = false;
      bar.classList.remove('is-drag');
      try { track.releasePointerCapture(e.pointerId); } catch (_) {}
      const t = pendingT;
      pendingT = null;
      if (t != null) commit(t);      // 松手一定落到最后目标
      paint();
      setTimeout(() => { previewing = false; bar.classList.remove('is-preview'); paint(); }, 700);
    };
    const onLeave = () => {
      if (dragging) return;
      previewing = false;
      bar.classList.remove('is-preview');
      paint();
    };

    bar.addEventListener('pointerdown', onDown);
    bar.addEventListener('pointermove', onMove);
    bar.addEventListener('pointerup', onUp);
    bar.addEventListener('pointercancel', onUp);
    bar.addEventListener('pointerleave', onLeave);
    bar.addEventListener('click', (e) => e.stopPropagation());
    // 播放器事件一帧里可能来好几条（time-pos + seeked + pause…），合并到下一帧统一画一次
    let raf = 0;
    const schedule = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => { raf = 0; paint(); });
    };
    ['timeupdate', 'durationchange', 'loadedmetadata', 'seeked', 'play', 'pause'].forEach((n) => {
      video.addEventListener(n, schedule);
    });
    // mpv 的 time-pos 是逐帧上报的，但暂停/跳转后偶尔会漏一帧，补一个低频兜底
    ticker = setInterval(() => { if (!dragging && !previewing) paint(); }, 400);
    paint();
    return {
      paint,
      stop() {
        clearInterval(ticker);
        ticker = null;
        if (raf) { cancelAnimationFrame(raf); raf = 0; }
      },
    };
  }

  function bind(v) {
    const video = videoEl();   // mpv 模式为适配器，浏览器模式为真实 <video>

    // 先恢复音量再挂载播放源；改动会经 volumechange 防抖写回 config.json
    initVolume(video);
    initLaunch();

    document.getElementById('pl-back').addEventListener('click', () => App.back());
    // 画面现在收得到鼠标了（mpv 画布已做穿透），所以画面上的操作都绑在 .stage 上
    const stageEl = document.getElementById('pl-stage');
    const onStageContext = (e) => {
      e.preventDefault();
      const items = [];
      if (document.fullscreenElement) {
        items.push({ label: '退出全屏', icon: 'shrink', onClick: () => toggleFullscreen(videoEl()) });
        items.push({ sep: true });
      }
      items.push(
        {
          label: '从库中移除（保留文件）', icon: 'trash', danger: true,
          onClick: () => LibraryView.hideFromLibrary([v.id]),
        },
        { label: '在资源管理器中显示', icon: 'external', onClick: () => API.openFolder(v.id).catch((err) => UI.toast(err.message, 'error')) },
      );
      UI.contextMenu(e.clientX, e.clientY, items);
    };
    if (stageEl) {
      // 全屏时控制条被搬进 .stage 底部的 dock 里，它们的点击会冒泡到画面，
      // 必须排除掉，否则点「播放」会先触发画面的播放/暂停，等于连按两次。
      const inDock = (e) => !!(e.target && e.target.closest && e.target.closest('.fs-dock'));
      stageEl.addEventListener('contextmenu', (e) => { if (inDock(e)) { e.preventDefault(); return; } onStageContext(e); });
      // 点画面 = 播放/暂停（和 PotPlayer 一致）；双击 = 全屏
      let clickTimer = null;
      stageEl.addEventListener('click', (e) => {
        if (e.button !== 0 || inDock(e)) return;
        if (e.target && e.target.closest && e.target.closest('.stage-msg')) return; // 加载提示里的按钮
        if (clickTimer) { clearTimeout(clickTimer); clickTimer = null; return; }     // 第二下属于双击
        clickTimer = setTimeout(() => {
          clickTimer = null;
          if (fsDockPanel) dockPost({ type: 'closePanel' });
          togglePlay(videoEl());
        }, 220);
      });
      stageEl.addEventListener('dblclick', (e) => {
        if (inDock(e)) return;
        if (e.target && e.target.closest && e.target.closest('.stage-msg')) return;
        clearTimeout(clickTimer);
        clickTimer = null;
        e.preventDefault();
        toggleFullscreen(videoEl());
      });
      // 鼠标在画面上滚轮 → 滚动页面（而不是被 mpv 吃掉做成调音量）
      stageEl.addEventListener('wheel', (e) => {
        if (inDock(e)) return;
        const sc = document.getElementById('view');
        if (!sc) return;
        const before = sc.scrollTop;
        sc.scrollTop = before + e.deltaY;
        if (sc.scrollTop !== before) e.preventDefault();
      }, { passive: false });
    }
    // 原生 <video> 的右键菜单会冒泡到 .stage，不用重复绑定
    // 播放不改动 isNew（见 mpv 分支的说明）：保持列表顺序稳定，
    // 退出播放后原来的视频仍在原位。需要清除 NEW 时用右键「标记为已看」。

    document.getElementById('pl-openplayer').addEventListener('click', (e) => openWithPlayer(v.id, e.currentTarget));
    const modeSel = document.getElementById('pl-modesel');
    if (modeSel) modeSel.addEventListener('click', (e) => openModeMenu(v, e.currentTarget));

    /* ---- 快进 / 快退 / 播放控制 ---- */
    bindHoldButton(document.getElementById('pl-back15'), -1);
    bindHoldButton(document.getElementById('pl-fwd15'), 1);
    const playBtn = document.getElementById('pl-playbtn');
    if (playBtn) playBtn.addEventListener('click', () => togglePlay(video));

    /* ---- PotPlayer 风格控制（仅 mpv 模式）---- */
    const isMpv = MPV_ON();
    const speedBtn = document.getElementById('pl-speed');
    const shotBtn = document.getElementById('pl-shot');
    const adjBtn = document.getElementById('pl-adjust-btn');
    if (!isMpv) {
      [speedBtn, shotBtn, adjBtn].forEach((b) => { if (b) b.style.display = 'none'; });
    } else {
      curSpeed = savedSpeed();
      paintSpeed();
      if (speedBtn) speedBtn.addEventListener('click', (e) => { e.stopPropagation(); openSpeedMenu(speedBtn); });
      if (shotBtn) shotBtn.addEventListener('click', (e) => { e.stopPropagation(); takeScreenshot(); });
      if (adjBtn) adjBtn.addEventListener('click', (e) => { e.stopPropagation(); toggleTools(); });
      paintVideoAdjust(savedVideoAdjust());
      document.querySelectorAll('.adj-range').forEach((el) => {
        el.addEventListener('input', () => {
          const adj = savedVideoAdjust();
          adj[el.dataset.adj] = Number(el.value) || 0;
          const lab = document.querySelector(`[data-adjval="${el.dataset.adj}"]`);
          if (lab) lab.textContent = String(adj[el.dataset.adj]);
          applyVideoAdjust(adj, true);
        });
      });
      const adjReset = document.getElementById('pl-adj-reset');
      if (adjReset) adjReset.addEventListener('click', () => {
        const zero = { brightness: 0, contrast: 0, saturation: 0, gamma: 0 };
        applyVideoAdjust(zero, true);
        UI.toast('画面已恢复默认', null, 1000);
      });
    }

    /* ---- 全屏 ---- */
    const fsBtn = document.getElementById('pl-fs');
    if (fsBtn) fsBtn.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); toggleFullscreen(video); });
    paintFsButton();
    if (!fsBound) {
      fsBound = true;
      const onFsChange = () => {
        syncFsDock();
        paintFsButton();
        // 刚进全屏：先显示底部控制条，2 秒无操作再自动隐藏；退出全屏：清掉计时并收起浮层
        if (fsActiveStage()) wakeFsDock();
        else {
          clearTimeout(fsIdleTimer); fsIdleTimer = null;
          hideNativeDockNow();
        }
      };
      // 用浏览器控制条切全屏时也把按钮文字、底部 dock 同步过来
      document.addEventListener('fullscreenchange', onFsChange);
      document.addEventListener('webkitfullscreenchange', onFsChange);
      bindFsActivity();
    }
    syncFsDock();
    if (fsActiveStage()) wakeFsDock();
    document.addEventListener('keydown', onPlayerKeyDown, true);
    document.addEventListener('keyup', onPlayerKeyUp, true);
    window.addEventListener('blur', seekEnd);

    const ttime = document.getElementById('pl-ttime');
    const playLabel = document.getElementById('pl-playlabel');
    // 文本没变就不写 DOM：播放中这条会被 time-pos 反复触发
    let lastClock = '';
    let lastPlayLabel = '';
    const updateClock = () => {
      if (ttime) {
        const d = durationOf(video);
        const txt = `${Util.fmtDuration(video.currentTime) || '0:00'} / ${d ? Util.fmtDuration(d) : '--:--'}`;
        if (txt !== lastClock) { lastClock = txt; ttime.textContent = txt; }
      }
      if (playLabel) {
        const lbl = video.paused ? '播放' : '暂停';
        if (lbl !== lastPlayLabel) { lastPlayLabel = lbl; playLabel.textContent = lbl; }
      }
      // 进度条自己监听了同一批事件（timeupdate / play / pause / durationchange / loadedmetadata），
      // 这里不必再额外画一遍 —— 之前两边各画一次，等于每次播放事件都重排两回。
    };
    video.addEventListener('timeupdate', updateClock);
    video.addEventListener('loadedmetadata', updateClock);
    video.addEventListener('play', updateClock);
    video.addEventListener('pause', updateClock);
    video.addEventListener('durationchange', updateClock);
    updateClock();
    // 全屏控制条浮层（独立窗口）：持续把播放状态同步过去（时间类 100ms 节流，切换类立即推）
    ['timeupdate', 'seeked'].forEach((n) => video.addEventListener(n, () => pushDockState(false)));
    ['loadedmetadata', 'durationchange', 'play', 'pause', 'volumechange'].forEach((n) => video.addEventListener(n, () => pushDockState(true)));
    seekbarCtl = bindSeekbar(video);   // 进度条（拖动/点击跳转）

    bindRelated(v);
    document.getElementById('pl-tag-btn').addEventListener('click', () => LibraryView.editTagsFor([v.id]));
    document.getElementById('pl-rename').addEventListener('click', async () => {
      await LibraryView.renameVideo(v.id);
    });
    document.getElementById('pl-move').addEventListener('click', () => LibraryView.moveVideos([v.id]));
    document.getElementById('pl-open').addEventListener('click', () => API.openFolder(v.id).catch((e) => UI.toast(e.message, 'error')));
    const rt = document.getElementById('pl-refresh-thumb');
    if (rt) rt.addEventListener('click', () => LibraryView.refreshThumb(v.id));
    const cacheBtn = document.getElementById('pl-cache');
    if (cacheBtn) cacheBtn.addEventListener('click', () => makeCache(v));
    bindTagChips(v.id);
    bindTagInput(v.id);
    bindScrape(v.id);

    cleanup = () => {
      // 离开播放页时若还在全屏，先把窗口恢复正常，否则浏览器窗口会继续占满屏幕
      if (document.fullscreenElement) { try { document.exitFullscreen().catch(() => {}); } catch (e) {} }
      clearTimeout(fsIdleTimer);
      fsIdleTimer = null;
      const stg = document.getElementById('pl-stage');
      if (stg) stg.classList.remove('dock-idle');
      hideNativeDockNow();
      document.removeEventListener('keydown', onPlayerKeyDown, true);
      document.removeEventListener('keyup', onPlayerKeyUp, true);
      window.removeEventListener('blur', seekEnd);
      clearTimeout(seekState.holdTimer);
      clearInterval(seekState.tickTimer);
      clearTimeout(seekState.hudTimer);
      seekState.active = false;
      if (seekbarCtl) { try { seekbarCtl.stop(); } catch (e) {} seekbarCtl = null; }
      flushVolumeSave();   // 离开播放页时立即把最后一次音量写回，不等防抖
      closeLaunchDetail(); // 详情弹窗不能残留在别的页面上
      if (tagPopDispose) { try { tagPopDispose(); } catch (e) { /* 忽略 */ } tagPopDispose = null; }
      if (mse) { try { mse.destroy(); } catch (e) {} mse = null; }
      if (mpvVideo) { try { mpvVideo.destroy(); } catch (e) {} mpvVideo = null; }
      try { video.style.visibility = ''; } catch (e) {}
      try { video.pause(); video.removeAttribute('src'); video.load(); } catch (e) {}
    };
  }

  /** 外部播放器菜单 */
  function openWithPlayer(videoId, anchor) {
    const list = St.players || [];
    const def = St.settings.defaultPlayer || 'system';
    const rect = anchor && anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : { left: 20, bottom: 80 };
    const items = list.map((p) => ({
      label: p.name + (p.id === def ? '（默认）' : ''),
      icon: p.system ? 'external' : 'play',
      onClick: async () => {
        try {
          const r = await API.openWith(videoId, p.id);
          UI.toast(`已用 ${r.player} 打开`, 'ok');
        } catch (e) { UI.toast(e.message, 'error'); }
      },
    }));
    if (!items.length) items.push({ label: '系统默认程序', icon: 'external', onClick: () => API.openWith(videoId, 'system').catch((e) => UI.toast(e.message, 'error')) });
    items.push({ sep: true });
    items.push({ label: '管理播放器…', icon: 'gear', onClick: () => App.go('settings') });
    UI.contextMenu(rect.left, rect.bottom + 4, items);
  }

  /** 绑定播放页标签 chip（跳转筛选 + 移除）与女优/片商 chip；增删标签重渲染后重新调用即可 */
  function bindTagChips(id) {
    const chips = document.getElementById('pl-tags');
    if (chips) {
      chips.querySelectorAll('[data-tagjump]').forEach((b) => b.addEventListener('click', (e) => {
        jumpByTag(b.dataset.tagjump, e.ctrlKey || e.metaKey);
      }));
      chips.querySelectorAll('[data-untag]').forEach((b) => b.addEventListener('click', async () => {
        try {
          await API.setTags(id, [], [b.dataset.untag]);
          const set = new Set(St.tagStore.assignments[id] || []);
          set.delete(b.dataset.untag);
          if (set.size) St.tagStore.assignments[id] = [...set]; else delete St.tagStore.assignments[id];
          const wrap = document.getElementById('pl-tags');
          if (wrap) { wrap.outerHTML = tagEditorHtml(id); bindTagChips(id); bindTagInput(id); }
        } catch (e) { UI.toast(e.message, 'error'); }
      }));
    }
    const fj = document.getElementById('pl-facet-jump');
    if (fj) fj.querySelectorAll('[data-facetjump]').forEach((b) => b.addEventListener('click', () => {
      const name = b.dataset.facetname;
      if (b.dataset.facetjump === 'actress') jumpFilter({ filterActress: name });
      else jumpFilter({ filterStudio: name });
    }));
  }

  /**
   * 「+ 添加标签」输入框：下拉列出**全部**标签，可滚动、可搜索、可用方向键。
   *
   * 浮层挂在 <body> 上、用 fixed 定位（不是放在标签面板里）：
   * 播放页内容区 .view 和右侧栏都是滚动容器，absolute 浮层一旦超出容器上/下沿就被裁掉，
   * 用户看到的就是"标签只显示一半、选不到后面的"（用户反馈）。挂在 body 上就没有容器裁切问题，
   * 再按实际剩余空间决定朝下还是朝上、并把高度放到能放下的最大值。
   */
  function bindTagInput(id) {
    const input = document.getElementById('pl-tag-input');
    if (!input) return null;
    if (tagPopDispose) { try { tagPopDispose(); } catch (e) { /* 旧浮层清理失败不影响新的 */ } tagPopDispose = null; }

    let rows = [];
    let active = -1;
    let blurTimer = null;
    let followId = 0;
    let lastKey = '';

    const pop = document.createElement('div');
    pop.className = 'tag-suggest';
    pop.id = 'pl-tag-suggest';
    pop.style.display = 'none';
    document.body.appendChild(pop);

    // 手动添加标签的下拉只列用户标签；「发射 N 次」只能由发射按钮自动生成，不能在这里选到
    const allTags = () => St.userTags().slice()
      .sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh-Hans-CN'));
    const assignedIds = () => new Set(St.tagStore.assignments[id] || []);
    const LIMIT = 200;
    const MAX_H = 380;      // 再多就用滚轮，别把半个屏幕盖住
    const GAP = 6;
    const EDGE = 10;

    function build() {
      const raw = input.value.trim();
      const q = raw.toLowerCase();
      const has = assignedIds();
      // 已经加到这个视频上的标签不再列出（上方 chip 里已经有了）
      const pool = allTags().filter((t) => !has.has(t.id));
      const hit = q ? pool.filter((t) => String(t.name).toLowerCase().includes(q)) : pool;
      rows = hit.slice(0, LIMIT).map((t) => ({ id: t.id, name: t.name, color: t.color }));
      // 精确重名检查看全部标签（含自动标签），避免又建一个同名的「发射 N 次」
      const exact = (St.tagStore.tags || []).some((t) => String(t.name).toLowerCase() === q);
      if (raw && !exact) rows.unshift({ create: true, name: raw });
      if (hit.length > LIMIT) rows.push({ more: hit.length - LIMIT });
      return rows;
    }

    /**
     * mpv 的画面不是网页元素，而是一个原生子窗口 —— 它永远盖在网页内容之上，
     * 浮层的 z-index 再高也没用。所以摆放浮层时必须把视频区当成"禁区"绕开，
     * 否则往上展开到视频那一段就会被画面挡住，看起来就是"标签栏上方显示不全"。
     */
    function videoRect() {
      if (!MPV_ON()) return null;                      // 浏览器回退播放时画面就是网页元素，不存在遮挡
      const el = document.getElementById('pl-box') || document.getElementById('pl-stage');
      if (!el) return null;
      const v = el.getBoundingClientRect();
      return v.width && v.height ? v : null;
    }

    /** 输入框位置 + 窗口尺寸 + 视频区位置：三者任一变化都需要重新摆位 */
    function measureKey() {
      const r = input.getBoundingClientRect();
      const v = videoRect();
      return `${Math.round(r.top)}|${Math.round(r.left)}|${window.innerWidth}|${window.innerHeight}|`
        + (v ? `${Math.round(v.top)},${Math.round(v.bottom)},${Math.round(v.left)},${Math.round(v.right)}` : '');
    }

    /** 按输入框位置、窗口大小和视频区（禁区）挑一条能放得下的横带，贴着输入框摆放浮层 */
    function place() {
      const r = input.getBoundingClientRect();
      if (!r.width && !r.height) { hide(); return; }   // 输入框已经不在页面上了
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const v = videoRect();
      lastKey = measureKey();
      pop.style.maxHeight = 'none';
      const want = Math.min(pop.scrollHeight, MAX_H);
      const w = pop.offsetWidth || 240;
      const left = Math.max(EDGE, Math.min(r.left, vw - w - EDGE));
      const right = left + w;

      // 窗口内可用的竖直区间；视频区横向与浮层重叠时，把那一段挖掉
      let bands = [[EDGE, vh - EDGE]];
      if (v && right > v.left && left < v.right) {
        const next = [];
        for (const [a, b] of bands) {
          if (v.bottom <= a || v.top >= b) { next.push([a, b]); continue; }
          if (v.top - GAP > a) next.push([a, v.top - GAP]);
          if (v.bottom + GAP < b) next.push([v.bottom + GAP, b]);
        }
        bands = next;
      }

      const downAnchor = r.bottom + GAP;
      const upAnchor = r.top - GAP;
      const mid = (r.top + r.bottom) / 2;
      let best = null;
      for (const [a, b] of bands) {
        const h = Math.min(want, b - a);
        if (h < 72) continue;                          // 连 2 行都放不下，这条带不考虑
        let top;
        if (downAnchor >= a && downAnchor + h <= b) top = downAnchor;            // 朝下贴着输入框
        else if (upAnchor - h >= a && upAnchor <= b) top = upAnchor - h;          // 朝上贴着输入框
        else if (mid >= a && mid <= b) top = Math.max(a, Math.min(downAnchor, b - h));
        else continue;
        // 优先选能放得更高的；其次离输入框近的
        const score = h * 1000 - Math.min(900, Math.abs(top + h / 2 - mid));
        if (!best || score > best.score) best = { top, h, score };
      }

      pop.style.left = left + 'px';
      pop.style.bottom = 'auto';
      if (!best) {
        // 极端情况（视频几乎占满窗口）：退而求其次，至少保证浮层在窗口内完整可见
        const h = Math.min(want, Math.max(72, vh - EDGE * 2));
        pop.style.maxHeight = h + 'px';
        pop.style.top = Math.max(EDGE, Math.min(downAnchor, vh - h - EDGE)) + 'px';
        pop.classList.remove('up');
        return;
      }
      pop.style.maxHeight = best.h + 'px';
      pop.style.top = best.top + 'px';
      pop.classList.toggle('up', best.top + best.h <= r.top);
    }

    function paint(pickFirst) {
      build();
      const firstPickable = rows.findIndex((r) => !r.more);
      if (pickFirst || active >= rows.length || (active >= 0 && rows[active].more)) active = firstPickable;
      if (!rows.length) { hide(); return; }
      pop.innerHTML = `<div class="tag-suggest-list">${rows.map((r, i) => {
        if (r.more) return `<div class="tag-suggest-more">还有 ${r.more} 个，继续输入可缩小范围</div>`;
        const col = r.create ? 'var(--accent)' : (r.color || Util.colorFor(r.name));
        return `<div class="tag-suggest-item${i === active ? ' active' : ''}${r.create ? ' is-new' : ''}" data-i="${i}">
          <i class="dot" style="background:${esc(col)}"></i>
          <span class="nm">${esc(r.name)}</span>
          ${r.create ? '<span class="kind">新建</span>' : ''}
        </div>`;
      }).join('')}</div>`;
      pop.style.display = 'flex';
      // 标签一多就容易被误认为"只能选这几个"：底部固定一条提示，明确告诉大家可以滚轮 / 敲字。
      const pickable = rows.filter((r) => !r.more).length;
      if (pickable > 8) {
        const hint = document.createElement('div');
        hint.className = 'tag-suggest-hint';
        hint.textContent = `共 ${pickable} 个标签 · 滚轮滚动或敲字筛选`;
        pop.appendChild(hint);
      }
      place();
      startFollow();
      revealActive();
    }
    function hide() { pop.style.display = 'none'; active = -1; stopFollow(); }

    /**
     * 让选中项滚进可视区。
     * 不能用 scrollIntoView：浮层挂在 body 上，它会连带把页面一起滚动，
     * 表现为一展开下拉整个播放页就往上跳一下。
     */
    function revealActive() {
      const cur = pop.querySelector('.tag-suggest-item.active');
      const list = pop.querySelector('.tag-suggest-list');
      if (!cur || !list) return;
      const lr = list.getBoundingClientRect();
      const cr = cur.getBoundingClientRect();
      if (cr.top < lr.top) list.scrollTop -= lr.top - cr.top + 2;
      else if (cr.bottom > lr.bottom) list.scrollTop += cr.bottom - lr.bottom + 2;
    }

    /**
     * 下拉打开期间每帧比对输入框位置，变了就重新摆位。
     * 不依赖 scroll / resize 事件：播放页的滚动发生在 .view、右侧栏等内部容器上，
     * 事件时机和冒泡行为不够可靠，漏一次浮层就会和输入框脱开。
     */
    function follow() {
      followId = 0;
      if (pop.style.display === 'none') return;
      if (measureKey() !== lastKey) place();
      followId = requestAnimationFrame(follow);
    }
    function startFollow() { if (!followId) followId = requestAnimationFrame(follow); }
    function stopFollow() { if (followId) { cancelAnimationFrame(followId); followId = 0; } }

    tagPopDispose = () => {
      stopFollow();
      if (blurTimer) { clearTimeout(blurTimer); blurTimer = null; }
      if (pop.parentNode) pop.parentNode.removeChild(pop);
    };

    /** 把标签加到这个视频上，并刷新标签面板（面板重绘后重新绑定，下拉保持展开） */
    async function addTagId(tagId) {
      await API.setTags(id, [tagId], []);
      const set = new Set(St.tagStore.assignments[id] || []);
      set.add(tagId);
      St.tagStore.assignments[id] = [...set];
      const wrap = document.getElementById('pl-tags');
      if (wrap) { wrap.outerHTML = tagEditorHtml(id); bindTagChips(id); }
      const next = bindTagInput(id);          // 重新绑定会顺手清掉旧浮层
      const again = document.getElementById('pl-tag-input');
      if (again) again.focus();
      // 显式展开，不依赖 focus 事件：新输入框刚替换进 DOM，focus 不一定每次都触发
      if (next) next.open();
    }

    async function choose(row) {
      if (!row || row.more) return;
      try {
        if (row.create) {
          const res = await API.createTag(row.name, Util.colorFor(row.name));
          await addTagId(St.addTag(res.tag).id);
        } else {
          await addTagId(row.id);
        }
      } catch (e) { UI.toast(e.message, 'error'); }
    }

    input.addEventListener('focus', () => paint(true));
    input.addEventListener('input', () => paint(true));
    input.addEventListener('blur', () => {
      if (blurTimer) clearTimeout(blurTimer);
      blurTimer = setTimeout(() => { blurTimer = null; if (document.activeElement !== input) hide(); }, 140);
    });
    input.addEventListener('keydown', async (e) => {
      // 中文输入法选词时的回车不能当成"确认添加"
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        if (pop.style.display === 'none') { paint(true); e.preventDefault(); return; }
        const pickable = rows.map((r, i) => (r.more ? -1 : i)).filter((i) => i >= 0);
        if (!pickable.length) return;
        e.preventDefault();
        const cur = pickable.indexOf(active);
        const next = e.key === 'ArrowDown'
          ? (cur < 0 ? 0 : (cur + 1) % pickable.length)
          : (cur <= 0 ? pickable.length - 1 : cur - 1);
        active = pickable[next];
        pop.querySelectorAll('.tag-suggest-item').forEach((el) => el.classList.toggle('active', Number(el.dataset.i) === active));
        revealActive();
        return;
      }
      if (e.key === 'Escape') { hide(); return; }
      if (e.key === 'Enter') {
        e.preventDefault();
        if (pop.style.display === 'none') paint(true);
        const row = rows[active] || rows.find((r) => !r.more);
        if (row) choose(row);
      }
    });
    // 用 mousedown 抢在 blur 之前处理，否则点一下就被隐藏了
    pop.addEventListener('mousedown', (e) => {
      const item = e.target.closest && e.target.closest('.tag-suggest-item');
      if (!item) return;
      e.preventDefault();
      choose(rows[Number(item.dataset.i)]);
    });
    pop.addEventListener('mousemove', (e) => {
      const item = e.target.closest && e.target.closest('.tag-suggest-item');
      if (!item) return;
      active = Number(item.dataset.i);
      pop.querySelectorAll('.tag-suggest-item').forEach((el) => el.classList.toggle('active', el === item));
    });
    // 给调用方一个显式展开的入口（重绑后不依赖 focus 事件）
    return { open: () => paint(true), close: hide };
  }

  function bindScrape(id) {
    const btn = document.getElementById('pl-scrape');
    if (btn) btn.addEventListener('click', () => UI.scrapeDialog(id));
    loadSamples(id);
    const link = document.getElementById('pl-link');
    if (link) link.addEventListener('click', () => {
      const m = St.metaOf(id);
      if (m && m.link) window.open(m.link, '_blank');
    });
  }

  async function loadProbe(v) {
    if (v.probe && v.probe.ok) return;
    try {
      const info = await API.videoInfo(v.id);
      if (info.probe) {
        v.probe = info.probe;
        const panel = document.querySelector('.player-side .panel:last-child');
        if (panel) panel.outerHTML = fileInfoHtml(v);
      }
    } catch (e) { /* 忽略 */ }
  }

  async function makeCache(v) {
    const btn = document.getElementById('pl-cache') || document.getElementById('pl-cache2');
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = `<span class="spin" style="width:12px;height:12px"></span>转封装中…`;
    }
    stageMsg(`<div class="spin"></div><div>正在生成离线缓存，请稍候…大文件可能需要几分钟</div>`);
    try {
      await API.makeCache(v.id);
      UI.toast('缓存完成，进度条现在可以拖动', 'ok');
      App.go('play/' + v.id, true);
    } catch (e) {
      UI.toast(e.message, 'error');
      stageMsg(null);
      if (btn) { btn.disabled = false; btn.innerHTML = `${icon('database')}生成离线缓存`; }
    }
  }

  /** 只刷新刮削面板，避免整页重绘导致视频重新加载 */
  function refreshMeta(id) {
    const host = document.getElementById('pl-meta');
    if (!host) return;
    const wrap = document.createElement('div');
    wrap.innerHTML = metaHtml(id);
    host.replaceWith(wrap.firstElementChild);
    bindScrape(id);
  }

  function destroy() {
    closeLaunchDetail();
    if (tagPopDispose) { try { tagPopDispose(); } catch (e) { /* 忽略 */ } tagPopDispose = null; }
    if (mse) { try { mse.destroy(); } catch (e) {} mse = null; }
    if (cleanup) { cleanup(); cleanup = null; }
  }

  return { render, destroy, refreshMeta, openWithPlayer };
})();
