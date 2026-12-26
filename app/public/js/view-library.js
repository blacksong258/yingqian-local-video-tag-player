/* view-library.js — 视频库 */
window.LibraryView = (function () {
  const { esc, icon } = Util;
  let scrollTop = 0;
  let focusId = null;       // 从播放页返回时要定位的锚点卡片 id
  let anchorCardTop = null; // 锚点卡片在内容坐标里的顶部位置（offsetTop）
  let anchorOffset = null;  // 锚点卡片顶部相对 #view 可视区顶部的偏移

  function thumbUrl(v) {
    const meta = St.metaOf(v.id);
    if (meta && meta.posterFile) return `/api/videos/${v.id}/poster`;
    return `/api/videos/${v.id}/thumb?size=480`;
  }

  function tagChips(tags, opts) {
    opts = opts || {};
    if (!tags.length) {
      return opts.empty === false ? '' : '<span class="tag-empty">未打标签</span>';
    }
    return tags.map((t) => {
      const color = t.color || Util.colorFor(t.name);
      const active = St.hasTagFilter(t.id);
      return `<button class="chip tag-chip${active ? ' is-active' : ''}" data-tagjump="${t.id}" title="只看「${esc(t.name)}」的视频"
        style="background:color-mix(in srgb, ${esc(color)} 18%, transparent);border-color:color-mix(in srgb, ${esc(color)} 42%, transparent)">
        <i class="dot" style="background:${esc(color)}"></i><span class="nm">${esc(t.name)}</span></button>`;
    }).join('');
  }

  function badgeHtml(r) {
    const bits = [];
    if (r.v.isNew) bits.push('<span class="badge new">NEW</span>');
    if (r.v.missing) bits.push('<span class="badge missing">文件缺失</span>');
    return bits.join('');
  }

  function cardHtml(r) {
    const sel = St.selection.has(r.v.id);
    return `<article class="card${r.v.isNew ? ' is-new' : ''}${sel ? ' selected' : ''}" data-id="${r.v.id}">
      <div class="card-media">
        <img src="${thumbUrl(r.v)}" alt="" loading="lazy" />
        <div class="card-top">
          ${St.batch ? `<button class="checkbox${sel ? ' on' : ''}" data-check="${r.v.id}">${icon('check')}</button>` : ''}
          ${badgeHtml(r)}
          <div class="spacer"></div>
          <button class="btn icon sm ghost" data-menu="${r.v.id}" style="background:rgba(0,0,0,.5);border-color:rgba(255,255,255,.14);color:#fff">${icon('more')}</button>
        </div>
        <div class="card-bottom">
          ${r.duration ? `<span class="card-duration">${Util.fmtDuration(r.duration)}</span>` : ''}
          ${r.resolution ? `<span class="card-res">${esc(r.resolution)}</span>` : ''}
        </div>
      </div>
      <div class="card-body">
        <div class="card-title" title="${esc(r.title)}">${esc(r.title)}</div>
        <div class="card-file" title="${esc(r.v.fileName)}">${esc(r.v.fileName)}</div>
        <div class="card-tags">${tagChips(r.tags)}</div>
      </div>
    </article>`;
  }

  function rowHtml(r) {
    const sel = St.selection.has(r.v.id);
    return `<div class="row-card${r.v.isNew ? ' is-new' : ''}${sel ? ' selected' : ''}" data-id="${r.v.id}">
      <div class="row-thumb"><img src="${thumbUrl(r.v)}" loading="lazy" alt="" /></div>
      <div class="row-main">
        <div class="row-title">${badgeHtml(r)} ${esc(r.title)}</div>
        <div class="row-sub">${esc(r.v.fileName)} · ${Util.fmtBytes(r.v.size)}${r.duration ? ' · ' + Util.fmtDuration(r.duration) : ''}</div>
        <div class="row-tags">${tagChips(r.tags)}</div>
      </div>
      <div class="row-side">
        ${St.batch ? `<button class="checkbox${sel ? ' on' : ''}" data-check="${r.v.id}" style="border-color:var(--border-strong);background:var(--panel-3);color:${sel ? '#fff' : 'transparent'}">${icon('check')}</button>` : `<button class="btn icon sm ghost" data-menu="${r.v.id}">${icon('more')}</button>`}
      </div>
    </div>`;
  }

  function zoomHtml() {
    const w = St.cardWidth();
    return `<div class="zoom-ctl" title="预览大小：拖动滑块改变每个视频的显示尺寸与每行数量">
        <span class="zoom-ico">${icon('grid', 12)}</span>
        <input type="range" id="lib-zoom" min="${St.CARD_W_MIN}" max="${St.CARD_W_MAX}" step="2" value="${w}" aria-label="预览大小" />
        <span class="zoom-ico">${icon('grid', 17)}</span>
        <span class="zoom-val" id="lib-zoom-val">${w}px</span>
      </div>`;
  }

  function toolbarHtml() {
    const st = St.settings;
    return `<div class="lib-toolbar">
        <div class="search-box">
          ${icon('search')}
          <input class="input" id="lib-search" placeholder="搜索标题 / 文件名 / 标签 / 女优 / 片商" value="${esc(st.search || '')}" />
          <button class="search-clear${st.search ? '' : ' hide'}" id="lib-search-clear" title="清空">${icon('x')}</button>
        </div>
        <select class="select" id="lib-sort" style="width:auto;min-width:128px">
          ${St.SORT_OPTIONS.map((o) => `<option value="${o.value}"${st.sort === o.value ? ' selected' : ''}>${o.label}</option>`).join('')}
        </select>
        <div class="seg" id="lib-view">
          <button data-view="grid" class="${st.view === 'grid' ? 'active' : ''}" title="网格">${icon('grid')}</button>
          <button data-view="list" class="${st.view === 'list' ? 'active' : ''}" title="列表">${icon('list')}</button>
        </div>
        <div class="seg" id="lib-aspect" title="卡片比例">
          <button data-aspect="16:9" class="${st.cardAspect === '16:9' ? 'active' : ''}">16:9</button>
          <button data-aspect="2:3" class="${st.cardAspect === '2:3' ? 'active' : ''}">海报</button>
        </div>
        ${st.view === 'grid' || st.view === 'list' ? zoomHtml() : ''}
        <div class="lib-actions">
          <button class="btn ${St.batch ? 'primary' : ''}" id="lib-batch">${icon('check')}${St.batch ? '退出多选' : '多选'}</button>
        </div>
      </div>
      ${filterBarHtml()}`;
  }

  /** 顶部按刮削元数据分类查询：女优 / 片商；自定义标签交给左侧标签栏，避免重复 */
  function facetSelect(kind, label, iconName) {
    const st = St.settings;
    const key = kind === 'actress' ? 'filterActress' : 'filterStudio';
    const cur = st[key] || 'all';
    const opts = St.facetValues(kind);
    const none = St.facetNoneCount(kind);
    // 「女优」二字本身就是图鉴入口：点开看头像墙，点头像直接筛到对应作品
    const labelHtml = kind === 'actress'
      ? `<button class="filter-label facet-open" id="lib-actress-gallery" title="打开女优图鉴：头像 + 姓名，点击即可筛选作品">${icon(iconName, 13)}${label}<span class="facet-arrow">›</span></button>`
      : `<span class="filter-label">${icon(iconName, 13)}${label}</span>`;
    return `<div class="filter-group">
      ${labelHtml}
      <select class="select" id="lib-${kind}" style="width:auto;height:28px;font-size:12px;min-width:112px;max-width:190px" title="按${label}筛选（共 ${opts.length} 项）">
        <option value="all"${cur === 'all' ? ' selected' : ''}>全部${label}</option>
        <option value="__none__"${cur === '__none__' ? ' selected' : ''}>未填写 (${none})</option>
        ${opts.map((o) => `<option value="${esc(o.name)}"${cur === o.name ? ' selected' : ''}>${esc(o.name)} (${o.count})</option>`).join('')}
      </select>
    </div>`;
  }

  /* ---------- 女优图鉴：头像 + 姓名，点击直达该女优的作品 ---------- */
  const actressGalleryState = { items: [], keyword: '', busy: false, timer: null };

  function agHue(name) {
    let h = 0;
    for (const ch of String(name)) h = (h * 31 + ch.codePointAt(0)) % 360;
    return h;
  }
  function agInitial(name) {
    const chars = [...String(name || '')];
    return chars.length ? chars[0] : '?';
  }

  function openActressGallery() {
    const g = actressGalleryState;
    g.keyword = '';
    return UI.modal({
      title: '女优图鉴',
      wide: true, width: 900,
      body: `
        <div class="ag-head">
          <div class="ag-stat" id="ag-stat">正在读取…</div>
          <div class="ag-tools">
            <input class="input" id="ag-search" placeholder="搜索女优姓名" />
            <label class="ag-force"><input type="checkbox" id="ag-force" /> 重新抓取已有</label>
            <button class="btn sm" id="ag-refresh">${icon('refresh', 13)}从网站更新头像</button>
          </div>
        </div>
        <div class="ag-progress" id="ag-progress" hidden></div>
        <div class="ag-grid" id="ag-grid"><div class="ag-empty">正在读取女优列表…</div></div>
        <div class="ag-tip">点头像或姓名即筛选出这位女优的作品。头像来自刮削站点：刮削影片时自动收集，或点上方按钮批量更新；之后全部缓存在本地，离线也能看。</div>
      `,
      actions: [{ label: '关闭' }],
      onClose: () => { if (g.timer) { clearTimeout(g.timer); g.timer = null; } g.busy = false; },
      onMount: (api) => {
        const grid = api.body.querySelector('#ag-grid');
        const stat = api.body.querySelector('#ag-stat');
        const search = api.body.querySelector('#ag-search');
        const progress = api.body.querySelector('#ag-progress');
        const refreshBtn = api.body.querySelector('#ag-refresh');
        const forceBox = api.body.querySelector('#ag-force');

        function paint() {
          const kw = g.keyword.trim().toLowerCase();
          const all = g.items;
          const rows = all.filter((x) => !kw || x.name.toLowerCase().includes(kw));
          const withAvatar = all.filter((x) => x.hasAvatar).length;
          const works = all.reduce((n, x) => n + x.count, 0);
          stat.textContent = `共 ${all.length} 位 · ${withAvatar} 位已有头像 · ${works} 部作品${kw ? ` · 匹配 ${rows.length} 位` : ''}`;
          if (!rows.length) {
            grid.innerHTML = `<div class="ag-empty">${all.length ? '没有匹配的女优' : '还没有刮削出女优信息，先对视频执行「刮削」吧'}</div>`;
            return;
          }
          grid.innerHTML = rows.map((x) => `<button class="ag-card" data-agname="${esc(x.name)}" title="查看 ${esc(x.name)} 的 ${x.count} 部作品">
              <span class="ag-avatar" style="--ag-hue:${agHue(x.name)}">
                <span class="ag-initial">${esc(agInitial(x.name))}</span>
                ${x.hasAvatar ? `<img src="${esc(x.avatar)}" alt="" loading="lazy" />` : ''}
              </span>
              <b class="ag-name">${esc(x.name)}</b>
              <span class="ag-count">${x.count} 部作品</span>
              <span class="ag-edit" data-agedit="${esc(x.name)}" title="手动设置 / 清除头像">✎</span>
            </button>`).join('');
        }

        async function load() {
          try {
            const res = await API.actresses();
            if (!api.overlay.isConnected) return;
            g.items = Array.isArray(res.items) ? res.items : [];
            paint();
          } catch (e) {
            if (api.overlay.isConnected) grid.innerHTML = `<div class="ag-empty">读取失败：${esc(e.message || '未知错误')}</div>`;
          }
        }

        function jump(name) {
          api.close();
          St.saveSettings({ filterActress: name, search: '' });
          render();
          UI.toast(`已筛选「${name}」的作品`, 'ok');
          try {
            window.scrollTo({ top: 0, behavior: 'smooth' });
            const view = document.getElementById('view');
            if (view) view.scrollTop = 0;
          } catch (_) { /* 忽略滚动失败 */ }
        }

        grid.addEventListener('click', async (e) => {
          const edit = e.target.closest('[data-agedit]');
          if (edit) {
            const name = edit.dataset.agedit;
            const url = await UI.prompt('设置女优头像', '', `${name} · 图片地址（留空则清除头像）`, 'https://.../avatar.jpg');
            if (url === null) return;
            try {
              if (url) await API.setActressAvatar(name, url);
              else await API.clearActressAvatar(name);
              await load();
              UI.toast(url ? '头像已更新' : '头像已清除', 'ok');
            } catch (err) { UI.toast(err.message || '设置失败', 'error'); }
            return;
          }
          const card = e.target.closest('[data-agname]');
          if (card) jump(card.dataset.agname);
        });
        grid.addEventListener('error', (e) => {
          if (e.target && e.target.tagName === 'IMG') e.target.remove();
        }, true);
        search.addEventListener('input', () => { g.keyword = search.value; paint(); });

        refreshBtn.addEventListener('click', async () => {
          if (g.busy) return;
          g.busy = true;
          refreshBtn.disabled = true;
          progress.hidden = false;
          progress.textContent = '正在从刮削站点读取演员目录…';
          try {
            await API.refreshActressAvatars({ force: !!forceBox.checked, maxPages: 10 });
            const poll = async () => {
              if (!api.overlay.isConnected) { g.busy = false; return; }
              try {
                const s = await API.actressAvatarStatus();
                const j = s.job || {};
                progress.textContent = j.message || `处理中 ${j.done || 0}/${j.total || 0}${j.current ? ' · ' + j.current : ''}`;
                if (j.running) { g.timer = setTimeout(poll, 900); return; }
                g.busy = false;
                refreshBtn.disabled = false;
                await load();
                UI.toast(j.message || '头像更新结束', j.found ? 'ok' : null);
              } catch (err) {
                g.busy = false;
                refreshBtn.disabled = false;
                progress.textContent = '状态读取失败：' + (err.message || '未知错误');
              }
            };
            poll();
          } catch (e) {
            g.busy = false;
            refreshBtn.disabled = false;
            progress.textContent = '更新失败：' + (e.message || '未知错误');
          }
        });

        load();
      },
    });
  }

  function filterBarHtml() {
    const st = St.settings;
    const hasFilter = (st.filterTagIds || []).length || st.filterFolderId !== 'all' || st.search
      || (st.filterActress && st.filterActress !== 'all') || (st.filterStudio && st.filterStudio !== 'all');
    return `<div class="filter-bar">
        <div class="filter-group">
          <span class="filter-label">${icon('folder', 13)}文件夹</span>
          <select class="select" id="lib-folder" style="width:auto;height:28px;font-size:12px;min-width:110px">
            <option value="all">全部</option>
            ${St.folders.map((f) => `<option value="${f.id}"${st.filterFolderId === f.id ? ' selected' : ''}>${esc(f.name)}</option>`).join('')}
          </select>
        </div>
        <div class="filter-sep"></div>
        ${facetSelect('actress', '女优', 'star')}
        ${facetSelect('studio', '片商', 'film')}
        ${hasFilter ? `<button class="btn sm ghost" id="lib-clear">${icon('x')}清除筛选</button>` : ''}
      </div>`;
  }

  function activeFilterChips() {
    const st = St.settings;
    // 从播放页点标签/女优/片商跳来时，给一个明确的「返回播放」入口
    const backId = St.returnToPlayer;
    const backVideo = backId && St.videoById(backId);
    const backBtn = backVideo
      ? `<button class="return-play-btn" data-return-play="${esc(backId)}" title="返回刚才播放的视频">${icon('play', 13)}<span>返回播放：${esc(St.displayTitle(backVideo))}</span>${icon('arrowRight', 13)}</button>`
      : '';
    const chips = [];
    for (const id of st.filterTagIds || []) {
      if (id === '__untagged__') { chips.push({ label: '未打标签', id }); continue; }
      const t = St.tagById(id);
      if (t) chips.push({ label: t.name, id, color: t.color || Util.colorFor(t.name) });
    }
    if (st.search) chips.push({ label: `搜索：${st.search}`, clear: 'search' });
    if (st.filterActress && st.filterActress !== 'all') chips.push({ label: `女优：${st.filterActress === '__none__' ? '未填写' : st.filterActress}`, clear: 'actress' });
    if (st.filterStudio && st.filterStudio !== 'all') chips.push({ label: `片商：${st.filterStudio === '__none__' ? '未填写' : st.filterStudio}`, clear: 'studio' });
    if (st.filterFolderId !== 'all') {
      const f = St.folders.find((x) => x.id === st.filterFolderId);
      if (f) chips.push({ label: `文件夹：${f.name}`, clear: 'folder' });
    }
    if (!chips.length && !backBtn) return '';
    return `<div class="active-filters">
      ${backBtn}
      ${chips.length ? `<span class="filter-label">已筛选</span>` : ''}
      ${chips.map((c) => `<span class="chip af" ${c.clear ? `data-afclear="${c.clear}"` : `data-aftag="${c.id}"`} ${c.color ? `style="background:color-mix(in srgb, ${esc(c.color)} 20%, transparent);border-color:color-mix(in srgb, ${esc(c.color)} 45%, transparent)"` : ''}>
        <span class="nm">${esc(c.label)}</span><i class="af-x">${icon('x', 11)}</i></span>`).join('')}
      ${chips.length ? `<button class="btn sm ghost" id="af-reset">全部清除</button>` : ''}
    </div>`;
  }

  function selbarHtml() {
    const n = St.selection.size;
    if (!St.batch) return '';
    // 单选时才知道刮的是哪一条：已经刮过的直接显示「重新刮削」，和批量里的自动跳过区分开
    const only = n === 1 ? [...St.selection][0] : null;
    const scrapeLabel = only && St.metaOf(only) ? '重新刮削' : '刮削';
    return `<div class="selbar">
      <span class="count">已选 <b>${n}</b> 个</span>
      <button class="btn sm" data-sel="all">全选</button>
      <button class="btn sm" data-sel="tag" ${n ? '' : 'disabled'}>${icon('tag')}标签</button>
      <button class="btn sm" data-sel="move" ${n ? '' : 'disabled'}>${icon('move')}移动</button>
      <button class="btn sm" data-sel="seen" ${n ? '' : 'disabled'}>${icon('eye')}标记已看</button>
      <button class="btn sm danger" data-sel="hide" ${n ? '' : 'disabled'}>${icon('trash')}移除</button>
      <button class="btn sm" data-sel="scrape" ${n === 1 ? '' : 'disabled'}>${icon('sparkles')}${scrapeLabel}</button>
      <button class="btn sm ghost" data-sel="exit">${icon('x')}退出</button>
    </div>`;
  }

  function bodyHtml(rows) {
    const st = St.settings;
    if (!St.folders.length) {
      return `<div class="empty">
        ${icon('film')}
        <h3>还没有添加视频文件夹</h3>
        <p>添加本地目录后，影签会扫描其中的视频文件并生成缩略图。文件始终留在本地，不会被复制或上传。</p>
        <button class="btn primary" data-empty="add">${icon('plus')}添加文件夹</button>
      </div>`;
    }
    if (!rows.length) {
      return `<div class="empty">
        ${icon('search')}
        <h3>没有符合条件的视频</h3>
        <p>试着调整搜索词或清除筛选条件；如果是刚添加的目录，可以点「扫描全部」重新扫描。</p>
        <button class="btn" data-empty="clear">${icon('x')}清除筛选</button>
      </div>`;
    }
    const w = St.effectiveCardWidth();
    const gap = St.gridGap();
    if (st.view === 'list') {
      return `<div class="list" style="--row-thumb:${St.rowThumbWidth()}px">${rows.map(rowHtml).join('')}</div>`;
    }
    return `<div class="grid${st.cardAspect === '2:3' ? ' aspect-23' : ''}" style="--card-w:${w}px;--card-gap:${gap}px">${rows.map(cardHtml).join('')}</div>`;
  }

  function subText(rows) {
    const tagged = Object.keys(St.tagStore.assignments).filter((id) => St.videoById(id)).length;
    const parts = [`共 ${St.videos.length} 个视频`];
    if (rows.length !== St.videos.length) parts.push(`当前筛出 ${rows.length} 个`);
    parts.push(`已打标签 ${tagged} 个`);
    if (St.newCount()) parts.push(`新片 ${St.newCount()} 个`);
    if (St.hidden.length) parts.push(`已隐藏 ${St.hidden.length} 个（可恢复）`);
    return parts.join(' · ');
  }

  function render() {
    const el = document.getElementById('view');
    const rows = St.filteredRows();
    el.innerHTML = `
      <div class="lib-sticky">
        <div class="page-head">
          <div>
            <h1 class="page-title">${icon('film', 20)}视频库</h1>
            <p class="page-sub">${subText(rows)}</p>
          </div>
          <div class="row">
            ${St.newCount() ? `<button class="btn sm" id="lib-see-new" title="把 ${St.newCount()} 个新片标记为已看">${icon('eye')}标记 ${St.newCount()} 个已看</button>` : ''}
            <button class="btn" id="lib-add">${icon('plus')}添加文件夹</button>
            <button class="btn primary" id="lib-rescan">${icon('refresh')}扫描全部</button>
          </div>
        </div>
        ${toolbarHtml()}
        ${activeFilterChips()}
      </div>
      <div id="lib-body">${bodyHtml(rows)}</div>
      ${selbarHtml()}`;
    bind();
    restoreScroll(el);
    updateZoomLabel();
    if (window.App && App.updateChrome) App.updateChrome();
  }

  /**
   * 恢复视频库滚动位置。
   * ★ 根因：.view 的 CSS 是 scroll-behavior:smooth，直接给 scrollTop 赋值会触发
   *   平滑动画，返回时动画进行中被打断 -> 看起来像"跳回第一行"。
   *   修复：恢复期间强制切成 auto 瞬时跳，完成（下一帧）后再还原 smooth。
   *   锚点：记录离开时"锚卡片的内容坐标 - 视口偏移"，返回后直接换算，不迭代。
   */
  function restoreScroll(el) {
    const prevBehavior = el.style.scrollBehavior;
    el.style.scrollBehavior = 'auto';
    // 先恢复数字位置；若有锚点，用锚点内容坐标换算（更抗列表重排）
    if (focusId && anchorCardTop != null && anchorOffset != null) {
      const c = el.querySelector(`.card[data-id="${CSS.escape(focusId)}"], .row-card[data-id="${CSS.escape(focusId)}"]`);
      if (c) el.scrollTop = Math.max(0, c.offsetTop - anchorOffset);
    } else {
      el.scrollTop = scrollTop;
    }
    focusId = null;
    scrollTop = el.scrollTop;
    // 下一帧还原 smooth，保证之后的正常滚动仍是平滑的
    requestAnimationFrame(() => { el.style.scrollBehavior = prevBehavior; });
  }

  function renderBody() {
    const wrap = document.getElementById('lib-body');
    if (!wrap) return render();
    const rows = St.filteredRows();
    wrap.innerHTML = bodyHtml(rows);
    const sub = document.querySelector('.page-sub');
    if (sub) sub.textContent = subText(rows);
    const bar = document.querySelector('.selbar');
    if (bar) bar.outerHTML = selbarHtml();
    else if (St.batch) document.getElementById('view').insertAdjacentHTML('beforeend', selbarHtml());
    if (!St.batch && document.querySelector('.selbar')) document.querySelector('.selbar').remove();
    // 已筛选提示行
    const af = document.querySelector('.active-filters');
    if (af) af.outerHTML = activeFilterChips();
    else if (activeFilterChips()) {
      const sticky = document.querySelector('.lib-sticky');
      if (sticky) sticky.insertAdjacentHTML('beforeend', activeFilterChips());
    }
    bindActiveFilters();
    bindBody();
    updateZoomLabel();
  }

  // 只重刷筛选条与正文（不动搜索框焦点）
  function refreshFilterBar() {
    const old = document.querySelector('.filter-bar');
    if (old) old.outerHTML = filterBarHtml();
    bindFilter();
    renderBody();
  }

  function updateZoomLabel() {
    const label = document.getElementById('lib-zoom-val');
    if (!label) return;
    const grid = document.querySelector('.grid');
    if (!grid) {
      label.textContent = `${St.effectiveCardWidth()}px`;
      return;
    }
    const cards = [...grid.querySelectorAll('.card')];
    if (!cards.length) { label.textContent = `${St.effectiveCardWidth()}px`; return; }
    const top = cards[0].offsetTop;
    const perRow = cards.filter((c) => Math.abs(c.offsetTop - top) < 4).length;
    label.textContent = `每行 ${perRow || 1} 个`;
  }

  /* ---------- 事件 ---------- */
  function bind() {
    const el = document.getElementById('view');
    const search = el.querySelector('#lib-search');
    if (search) {
      const clearBtn = el.querySelector('#lib-search-clear');
      search.addEventListener('input', Util.debounce(() => {
        if (clearBtn) clearBtn.classList.toggle('hide', !search.value);
        St.saveSettings({ search: search.value });
        renderBody();
      }, 200));
    }
    const sc = el.querySelector('#lib-search-clear');
    if (sc) sc.addEventListener('click', () => { St.saveSettings({ search: '' }); render(); });

    const sort = el.querySelector('#lib-sort');
    if (sort) sort.addEventListener('change', () => { onSortChange(sort.value); });

    el.querySelectorAll('#lib-view button').forEach((b) => b.addEventListener('click', () => {
      St.saveSettings({ view: b.dataset.view });
      render();
    }));
    el.querySelectorAll('#lib-aspect button').forEach((b) => b.addEventListener('click', () => {
      St.saveSettings({ cardAspect: b.dataset.aspect });
      render();
    }));

    const zoom = el.querySelector('#lib-zoom');
    if (zoom) {
      const paintZoom = () => {
        const wrap = document.getElementById('lib-body');
        if (!wrap) return;
        const rows = St.filteredRows();
        wrap.innerHTML = bodyHtml(rows);
        bindBody();
        updateZoomLabel();
      };
      // 拖动滑块时 input 事件很密，每次都整页重排会明显卡顿 —— 合并到一帧一次
      let zoomRaf = 0;
      const apply = () => {
        St.saveSettings({ cardWidth: Number(zoom.value) });
        if (zoomRaf) return;
        zoomRaf = requestAnimationFrame(() => { zoomRaf = 0; paintZoom(); });
      };
      zoom.addEventListener('input', apply);           // 拖动时实时缩放
      zoom.addEventListener('change', () => {
        if (zoomRaf) { cancelAnimationFrame(zoomRaf); zoomRaf = 0; }
        paintZoom();                                   // 松手时一定落到最终值
        if (window.App && App.updateChrome) App.updateChrome();
      });
    }

    const add = el.querySelector('#lib-add');
    if (add) add.addEventListener('click', addFolder);
    const rescan = el.querySelector('#lib-rescan');
    if (rescan) rescan.addEventListener('click', () => App.scanAll(rescan));
    const scan = el.querySelector('#lib-scan');
    if (scan) scan.addEventListener('click', () => App.scanAll(scan));
    const batchBtn = el.querySelector('#lib-batch');
    if (batchBtn) batchBtn.addEventListener('click', () => {
      St.batch = !St.batch;
      if (!St.batch) St.selection.clear();
      render();
    });
    const seeNew = el.querySelector('#lib-see-new');
    if (seeNew) seeNew.addEventListener('click', async () => {
      await API.seeAllNew();
      await St.reload();
      render();
      UI.toast('已把新片标记为已看', 'ok');
    });
    el.querySelectorAll('[data-empty]').forEach((b) => b.addEventListener('click', () => {
      if (b.dataset.empty === 'add') addFolder();
      else clearFilters();
    }));
    const afReset = el.querySelector('#af-reset');
    if (afReset) afReset.addEventListener('click', clearFilters);
    bindActiveFilters();
    el.addEventListener('scroll', () => {
      // ★ 只在视频库页面记录位置。进入播放页时 app.js 会把 #view 的 scrollTop 清零，
      //   那个滚动事件也会冒泡到这里；如果不加守卫，记住的位置就被 0 覆盖，
      //   退出播放后回到视频库就"跳回最上"了。
      if (window.App && App.route() !== 'library') return;
      scrollTop = el.scrollTop;
      const sticky = el.querySelector('.lib-sticky');
      if (sticky) sticky.classList.toggle('is-stuck', el.scrollTop > 6);
    });
    bindFilter();
    bindBody();
  }

  function bindActiveFilters() {
    const el = document.getElementById('view');
    const back = el.querySelector('[data-return-play]');
    if (back) back.addEventListener('click', () => {
      const id = back.dataset.returnPlay;
      if (St.videoById(id)) App.go('play/' + id);
    });
    el.querySelectorAll('[data-afclear]').forEach((b) => b.addEventListener('click', () => {
      const k = b.dataset.afclear;
      if (k === 'search') St.saveSettings({ search: '' });
      if (k === 'folder') St.saveSettings({ filterFolderId: 'all' });
      if (k === 'actress') St.saveSettings({ filterActress: 'all' });
      if (k === 'studio') St.saveSettings({ filterStudio: 'all' });
      render();
    }));
    el.querySelectorAll('[data-aftag]').forEach((b) => b.addEventListener('click', () => {
      const id = b.dataset.aftag;
      St.saveSettings({ filterTagIds: (St.settings.filterTagIds || []).filter((x) => x !== id) });
      render();
    }));
  }

  function bindFilter() {    const el = document.getElementById('view');
    const folderSel = el.querySelector('#lib-folder');
    if (folderSel) folderSel.addEventListener('change', () => { St.saveSettings({ filterFolderId: folderSel.value }); render(); });
    const actressSel = el.querySelector('#lib-actress');
    if (actressSel) actressSel.addEventListener('change', () => { St.saveSettings({ filterActress: actressSel.value }); render(); });
    const galleryBtn = el.querySelector('#lib-actress-gallery');
    if (galleryBtn) galleryBtn.addEventListener('click', openActressGallery);
    const studioSel = el.querySelector('#lib-studio');
    if (studioSel) studioSel.addEventListener('change', () => { St.saveSettings({ filterStudio: studioSel.value }); render(); });
    const clear = el.querySelector('#lib-clear');
    if (clear) clear.addEventListener('click', clearFilters);
  }

  /** 给一张卡片绑事件（bindBody 与单卡局部刷新共用，避免两套逻辑走偏） */
  function bindCard(card) {
    const id = card.dataset.id;
    if (!id) return;
    card.addEventListener('click', (e) => {
      if (e.target.closest('[data-menu]') || e.target.closest('[data-check]')) return;
      if (e.target.closest('[data-tagjump]')) {
        e.stopPropagation();
        St.setTagFilter(e.target.closest('[data-tagjump]').dataset.tagjump, e.ctrlKey || e.metaKey);
        render();
        return;
      }
      if (St.batch) {
        St.select(id);
        card.classList.toggle('selected', St.selection.has(id));
        updateCheckboxes();
        updateSelbar();
        return;
      }
      App.go('play/' + id);
    });
    card.addEventListener('dblclick', () => App.go('play/' + id));
    card.addEventListener('contextmenu', (e) => {
      if (e.target.closest('[data-tagjump]')) return;
      e.preventDefault();
      openMenu(id, e.clientX, e.clientY);
    });
    const menuBtn = card.querySelector('[data-menu]');
    if (menuBtn) menuBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const rect = menuBtn.getBoundingClientRect();
      openMenu(id, rect.left, rect.bottom + 4);
    });
    const check = card.querySelector('[data-check]');
    if (check) check.addEventListener('click', (e) => {
      e.stopPropagation();
      St.select(id);
      card.classList.toggle('selected', St.selection.has(id));
      updateCheckboxes();
      updateSelbar();
    });
    // 缩略图没生成好时回退到低分辨率封面，避免留一块空白
    const img = card.querySelector('img');
    if (img && !img.dataset.fbBound) {
      img.dataset.fbBound = '1';
      img.addEventListener('error', () => {
        if (img.dataset.fb) return;
        img.dataset.fb = '1';
        img.src = `/api/videos/${id}/thumb?size=480`;
      });
    }
  }

  function bindBody() {
    const el = document.getElementById('view');
    el.querySelectorAll('.card, .row-card').forEach(bindCard);
    document.querySelectorAll('[data-sel]').forEach((b) => b.addEventListener('click', onSelAction));
  }

  /**
   * 只重画一张卡片。
   * 刮削完、静默改标签这类「只动一条数据」的操作，以前会走 App.rerender() 整库重绘，
   * 800 多张卡片加缩略图一起重建，点一下要卡一两秒。这里换成原地替换，眼睛几乎无感。
   * 返回 false 表示这张卡不在当前视图（被筛掉了/不在这一页），调用方再退回全量重绘。
   */
  function refreshOne(id) {
    const el = document.getElementById('view');
    if (!el) return false;
    const node = el.querySelector(`.card[data-id="${CSS.escape(id)}"], .row-card[data-id="${CSS.escape(id)}"]`);
    if (!node) return false;
    const r = St.filteredRows().find((x) => x.v.id === id);
    if (!r) return false;
    const html = St.settings.view === 'list' ? rowHtml(r) : cardHtml(r);
    const box = document.createElement('div');
    box.innerHTML = html;
    const fresh = box.firstElementChild;
    if (!fresh) return false;
    node.replaceWith(fresh);
    bindCard(fresh);
    updateZoomLabel();
    return true;
  }

  /** 切换排序：选「随机排布」时立刻重新洗牌，不用等下次开软件 */
  function onSortChange(value) {
    if (value === 'random') St.reshuffle();
    St.saveSettings({ sort: value });
    renderBody();
  }

  function updateCheckboxes() {
    document.querySelectorAll('.card, .row-card').forEach((card) => {
      const on = St.selection.has(card.dataset.id);
      card.classList.toggle('selected', on);
      const box = card.querySelector('[data-check]');
      if (box) box.classList.toggle('on', on);
    });
  }

  function updateSelbar() {
    const bar = document.querySelector('.selbar');
    if (bar) bar.outerHTML = selbarHtml();
    else if (St.batch && document.getElementById('view')) document.getElementById('view').insertAdjacentHTML('beforeend', selbarHtml());
    if (!St.batch && document.querySelector('.selbar')) document.querySelector('.selbar').remove();
    document.querySelectorAll('[data-sel]').forEach((b) => b.addEventListener('click', onSelAction));
  }

  function clearFilters() {
    St.clearFilters();
    render();
  }

  /* ---------- 操作 ---------- */
  async function addFolder() {
    const picked = await UI.folderPicker({ title: '添加视频文件夹' });
    if (!picked) return;
    try {
      const res = await API.addFolder(picked);
      await St.reload();
      App.rerender();
      UI.toast(res.scan ? `已添加，新增 ${res.scan.added} 个视频` : '文件夹已添加', 'ok');
    } catch (e) { UI.toast(e.message, 'error'); }
  }

  async function renameVideo(id) {
    const v = St.videoById(id);
    if (!v) return;
    const name = await UI.prompt('重命名文件', v.fileName, '文件名（含扩展名）', '新文件名');
    if (!name || name === v.fileName) return;
    try {
      const res = await API.renameVideo(id, name);
      v.fileName = res.video.fileName;
      v.path = res.video.path;
      v.ext = res.video.ext;
      App.rerender();
      UI.toast('已重命名', 'ok');
    } catch (e) { UI.toast(e.message, 'error'); }
  }

  async function moveVideos(ids) {
    if (!ids.length) return;
    const folders = St.folders;
    UI.modal({
      title: `移动 ${ids.length} 个文件`,
      body: `<div class="field"><label>目标文件夹（在磁盘上真实移动）</label>
        <div class="panel-list" id="mv-list">
          ${folders.map((f) => `<button class="item" data-dir="${esc(f.path)}" style="cursor:pointer;text-align:left">
            <div class="item-ico">${icon('folder')}</div>
            <div class="item-main"><b>${esc(f.name)}</b><span>${esc(f.path)}</span></div>
          </button>`).join('')}
          <button class="item" data-browse="1" style="cursor:pointer;text-align:left">
            <div class="item-ico">${icon('drive')}</div>
            <div class="item-main"><b>其他目录…</b><span>浏览本机文件夹</span></div>
          </button>
        </div></div>`,
      actions: [{ label: '取消' }],
      onMount: (api) => {
        api.overlay.querySelectorAll('[data-dir]').forEach((b) => b.addEventListener('click', async () => {
          api.close();
          await doMove(ids, b.dataset.dir);
        }));
        api.overlay.querySelector('[data-browse]').addEventListener('click', async () => {
          api.close();
          const dir = await UI.folderPicker({ title: '选择目标目录', confirmLabel: '移动到这里' });
          if (dir) await doMove(ids, dir);
        });
      },
    });
  }

  async function doMove(ids, dir) {
    let ok = 0;
    const errs = [];
    for (const id of ids) {
      try { await API.moveVideo(id, dir); ok += 1; } catch (e) { errs.push(e.message); }
    }
    await St.reload();
    St.selection.clear();
    App.rerender();
    if (ok) UI.toast(`已移动 ${ok} 个文件`, 'ok');
    if (errs.length) UI.toast(errs[0], 'error');
  }

  async function editTagsFor(ids) {
    if (!ids.length) return;
    const single = ids.length === 1;
    const selected = single ? St.tagIdsOf(ids[0]) : [];
    const result = await UI.tagPicker({
      title: single ? '编辑标签' : `为 ${ids.length} 个视频添加标签`,
      selectedIds: selected,
    });
    if (!result) return;
    try {
      if (single) {
        // 标签选择器里不显示「发射 N 次」自动标签，保存时要原样保留，不能当成被取消勾选而删掉
        const autoIds = St.tagIdsOf(ids[0]).filter((tid) => St.isAutoTag(St.tagById(tid)));
        await St.setVideoTagIds(ids[0], [...new Set([...result, ...autoIds])]);
      } else {
        for (const id of ids) {
          const add = result.filter((t) => !St.tagIdsOf(id).includes(t));
          if (add.length) await API.setTags(id, add, []);
          const set = new Set([...(St.tagStore.assignments[id] || []), ...add]);
          St.tagStore.assignments[id] = [...set];
        }
      }
      App.rerender();
      UI.toast('标签已更新', 'ok');
    } catch (e) { UI.toast(e.message, 'error'); }
  }

  function openMenu(id, x, y) {
    const v = St.videoById(id);
    if (!v) return;
    const ids = St.batch && St.selection.size ? [...St.selection] : [id];
    const has = new Set(St.tagIdsOf(id));
    const quickTags = St.userTags().slice(0, 6);
    UI.contextMenu(x, y, [
      { label: '播放', icon: 'play', onClick: () => App.go('play/' + id) },
      { label: '播放方式', icon: 'gear', children: playModeItems(id) },
      { label: '用其他播放器打开', icon: 'external', children: playerMenuItems(ids) },
      { sep: true },
      ...(quickTags.length ? [{ head: '标签（点击切换）' }] : []),
      ...quickTags.map((t) => ({
        label: `${has.has(t.id) ? '● ' : '○ '}${t.name}`,
        icon: 'tag',
        onClick: async () => {
          await St.toggleVideoTag(id, t.id);
          App.rerender();
        },
      })),
      ...(quickTags.length ? [{ sep: true }] : []),
      { label: ids.length > 1 ? `编辑标签（${ids.length} 个）…` : '添加 / 移除标签…', icon: 'tag', onClick: () => editTagsFor(ids) },
      { sep: true },
      { label: '重命名…', icon: 'edit', onClick: () => renameVideo(id) },
      { label: '移动文件…', icon: 'move', onClick: () => moveVideos(ids) },
      { sep: true },
      { label: St.metaOf(id) ? '重新刮削影视信息…' : '刮削影视信息…', icon: 'sparkles', onClick: () => UI.scrapeDialog(id) },
      { label: '刷新缩略图', icon: 'image', onClick: () => refreshThumb(id) },
      { label: v.isNew ? '标记为已看' : '标记为新片', icon: 'eye', onClick: async () => { await St.markSeen(id, !v.isNew); App.rerender(); } },
      { sep: true },
      { label: '在资源管理器中显示', icon: 'external', onClick: () => API.openFolder(id).catch((e) => UI.toast(e.message, 'error')) },
      { sep: true },
      {
        label: ids.length > 1 ? `从库中移除（${ids.length} 个，保留文件）` : '从库中移除（保留文件）',
        icon: 'trash', danger: true, onClick: () => hideFromLibrary(ids),
      },
    ]);
  }

  /** 生成「播放方式」子菜单：手动指定内置播放器的解码方案 */
  function playModeItems(id) {
    const cur = St.getPlayForce(id);
    const modes = [
      { id: 'auto', label: '实时转码（首选）' },
      { id: 'copy', label: '转封装播放（可拖动）' },
      { id: 'direct', label: '原文件直出' },
      { id: 'live', label: '兼容模式（整段推流）' },
    ];
    return modes.map((m) => ({
      label: (m.id === cur ? '● ' : '○ ') + m.label,
      icon: m.id === 'auto' ? 'sparkles' : 'play',
      onClick: () => {
        St.setPlayForce(id, m.id);
        App.go('play/' + id);
      },
    }));
  }

  /** 生成「用其他播放器打开」子菜单 */
  function playerMenuItems(ids) {
    const list = St.players || [];
    const def = St.settings.defaultPlayer || 'system';
    const items = list.map((p) => ({
      label: p.name + (p.id === def ? '（默认）' : ''),
      icon: p.system ? 'external' : 'play',
      onClick: () => openWith(ids, p.id),
    }));
    if (!items.length) {
      items.push({ label: '系统默认程序', icon: 'external', onClick: () => openWith(ids, 'system') });
      items.push({ label: '在设置里添加播放器…', icon: 'gear', onClick: () => App.go('settings') });
    } else {
      items.push({ sep: true });
      items.push({ label: '管理播放器…', icon: 'gear', onClick: () => App.go('settings') });
    }
    return items;
  }

  async function openWith(ids, playerId) {
    let ok = 0;
    const errs = [];
    for (const id of ids) {
      try { await API.openWith(id, playerId); ok += 1; } catch (e) { errs.push(e.message); }
    }
    if (ok) UI.toast(ok > 1 ? `已用播放器打开 ${ok} 个文件` : '已用播放器打开', 'ok');
    if (errs.length) UI.toast(errs[0], 'error');
  }

  /**
   * 右键 / 多选「从库中移除」：只在索引上打 hidden 标记。
   * 磁盘文件、标签、刮削数据都保留；手动扫描或「恢复显示」即可加回。
   */
  async function hideFromLibrary(ids) {
    const valid = [...new Set(ids)].filter((id) => St.videoById(id));
    if (!valid.length) return;
    const ok = await UI.confirm('从库中移除（保留文件）',
      `选中的 ${valid.length} 个视频将不再显示在影签里。<br/><br/>`
      + '<b>磁盘上的源文件不会被删除</b>，标签和刮削信息也都保留。'
      + '之后点「扫描全部」，或到「文件夹管理 → 已隐藏的视频」里点恢复，就能加回来。',
      '移除', true);
    if (!ok) return;
    try {
      const res = await API.hideVideos(valid);
      St.selection.clear();
      St.batch = false;
      await St.reload();
      // 从播放页触发时回到视频库，不要在已经不存在的视频上重绘播放器
      if (App.route() === 'play') App.go('library');
      else App.rerender();
      UI.toast(`已隐藏 ${res.hidden} 个视频（源文件保留）`, 'ok');
    } catch (e) { UI.toast(e.message, 'error'); }
  }

  async function refreshThumb(id) {
    try {
      await API.refreshThumb(id);
      UI.toast('缩略图已刷新', 'ok');
      App.rerender();
    } catch (e) { UI.toast(e.message, 'error'); }
  }

  async function onSelAction(e) {
    const act = e.currentTarget.dataset.sel;
    const ids = [...St.selection];
    if (act === 'all') {
      St.filteredRows().forEach((r) => St.selection.add(r.v.id));
      updateCheckboxes(); updateSelbar();
      return;
    }
    if (act === 'exit') { St.clearSelection(); render(); return; }
    if (act === 'tag') { await editTagsFor(ids); return; }
    if (act === 'move') { await moveVideos(ids); return; }
    if (act === 'seen') {
      for (const id of ids) await St.markSeen(id, false);
      St.selection.clear();
      App.rerender();
      UI.toast('已标记为已看', 'ok');
      return;
    }
    if (act === 'hide') { await hideFromLibrary(ids); return; }
    if (act === 'scrape' && ids.length === 1) UI.scrapeDialog(ids[0]);
  }

  /** 离开视频库前显式记下滚动位置（不依赖 scroll 事件的时序） */
  function saveScroll() {
    const el = document.getElementById('view');
    if (el && (window.App ? App.route() : 'library') === 'library') scrollTop = el.scrollTop;
  }

  /** 进入播放页前记下锚点卡片：内容坐标顶部 + 视口偏移，返回后精确还原 */
  function rememberFocus(id) {
    focusId = id || null;
    anchorCardTop = null;
    anchorOffset = null;
    if (id) {
      const el = document.getElementById('view');
      const card = el && el.querySelector(`.card[data-id="${CSS.escape(id)}"], .row-card[data-id="${CSS.escape(id)}"]`);
      if (card) {
        const er = el.getBoundingClientRect();
        const cr = card.getBoundingClientRect();
        anchorOffset = cr.top - er.top;                 // 相对视口顶部的偏移
        anchorCardTop = (cr.top - er.top) + el.scrollTop; // 卡片相对 #view 内容顶部的绝对位置
      }
    }
  }

  return { render, renderBody, saveScroll, rememberFocus, addFolder, openMenu, editTagsFor, moveVideos, refreshThumb, renameVideo, tagChips, refreshFilterBar, openWith, hideFromLibrary, playerMenuItems, playModeItems, openActressGallery, refreshOne, onSortChange };
})();
