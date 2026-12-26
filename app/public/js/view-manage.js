/* view-manage.js — 文件夹管理 / 标签管理 / 刮削源配置 / 设置 */
window.ManageView = (function () {
  const { esc, icon } = Util;

  /** 代理设置的人类可读标签 */
  function proxyLabel(v) {
    const s = String(v || 'auto').toLowerCase();
    if (s === 'off') return '直连';
    if (s === 'auto' || s === '') return '自动探测代理';
    return '代理 ' + v;
  }

  /* ================= 文件夹管理 ================= */
  function folders() {
    const el = document.getElementById('view');
    el.innerHTML = `
      <div class="page-head">
        <div>
          <h1 class="page-title">${icon('folder', 20)}文件夹管理</h1>
          <p class="page-sub">每个文件夹会被递归扫描（默认 4 层），视频文件始终留在原位置，不会被复制或上传。
            ${St.settings.autoScan !== false ? '已开启<b>自动扫描</b>：往目录里放入新视频会自动入库。' : '自动扫描已关闭（可在设置里开启）。'}</p>
        </div>
        <div class="row">
          <button class="btn" id="fd-scan">${icon('refresh')}扫描全部</button>
          <button class="btn primary" id="fd-add">${icon('plus')}添加文件夹</button>
        </div>
      </div>
      <div class="panel-list">
        ${St.folders.length ? St.folders.map((f) => {
          const count = St.videos.filter((v) => v.folderId === f.id).length;
          return `<div class="item${f.exists === false ? ' dim' : ''}">
            <div class="item-ico">${icon('folder')}</div>
            <div class="item-main">
              <b>${esc(f.name)} ${f.exists === false ? '<span class="badge missing">不可访问</span>' : ''}</b>
              <span>${esc(f.path)}</span>
              <span>${count} 个视频 · 上次扫描 ${f.lastScanAt ? Util.relTime(f.lastScanAt) : '未扫描'}</span>
            </div>
            <div class="item-side">
              <button class="btn sm" data-scan="${f.id}">${icon('refresh')}扫描</button>
              <button class="btn sm ghost" data-open="${f.id}">${icon('external')}打开</button>
              <button class="btn sm danger" data-del="${f.id}">${icon('trash')}从库中移除</button>
            </div>
          </div>`;
        }).join('') : `<div class="empty">${icon('folder')}<h3>还没有文件夹</h3><p>添加一个本地视频目录开始使用。支持 TS / MKV / MP4 / AVI 等常见格式。</p><button class="btn primary" id="fd-add2">${icon('plus')}添加文件夹</button></div>`}
      </div>
      <div class="panel" style="margin-top:14px">
        <h4>${icon('eyeOff')}已隐藏的视频（${St.hidden.length}）<span class="badge" style="margin-left:auto">源文件都还在</span></h4>
        <div class="hint" style="line-height:1.8;margin-bottom:10px">
          右键「从库中移除（保留文件）」的视频只是不再显示，磁盘文件与标签、刮削信息都保留。
          点下面的「全部恢复显示」，或回到视频库点「扫描全部」，就能把它们加回来。
        </div>
        ${St.hidden.length ? `<div class="hint" style="margin-bottom:10px;color:var(--text-dim)">最近隐藏：${St.hidden.slice(-3).map((h) => esc(h.fileName)).join('、')}</div>` : ''}
        <button class="btn sm" id="fd-restore" ${St.hidden.length ? '' : 'disabled'}>${icon('refresh')}全部恢复显示</button>
      </div>
      <p class="page-sub" style="margin-top:14px;line-height:1.8">
        提示：移除文件夹会清除索引、标签与刮削记录的关联，<b>不会删除磁盘上的任何文件</b>。
      </p>`;
    el.querySelector('#fd-add').addEventListener('click', LibraryView.addFolder);
    const a2 = el.querySelector('#fd-add2');
    if (a2) a2.addEventListener('click', LibraryView.addFolder);
    el.querySelector('#fd-scan').addEventListener('click', (e) => App.scanAll(e.currentTarget));
    el.querySelectorAll('[data-scan]').forEach((b) => b.addEventListener('click', async () => {
      await UI.withBusy(b, async () => {
        try {
          const res = await API.scanFolder(b.dataset.scan);
          await St.reload();
          App.rerender();
          UI.toast(`扫描完成：新增 ${res.scan.added} 个`, 'ok');
        } catch (e) { UI.toast(e.message, 'error'); }
      });
    }));
    el.querySelectorAll('[data-open]').forEach((b) => b.addEventListener('click', () => {
      const f = St.folders.find((x) => x.id === b.dataset.open);
      if (f) API.openFolder(null, f.path).catch((e) => UI.toast(e.message, 'error'));
    }));
    el.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => {
      const f = St.folders.find((x) => x.id === b.dataset.del);
      if (!f) return;
      const ok = await UI.confirm('从库中移除文件夹',
        `将移除「${esc(f.name)}」及其索引、标签、刮削记录。<br/><br/><b>磁盘上的文件不会被删除。</b>`,
        '移除', true);
      if (!ok) return;
      await API.removeFolder(f.id);
      await St.reload();
      App.rerender();
      UI.toast('已从库中移除', 'ok');
    }));
    const restore = el.querySelector('#fd-restore');
    if (restore) restore.addEventListener('click', async () => {
      try {
        const res = await API.restoreHidden();
        await St.reload();
        App.rerender();
        UI.toast(`已恢复 ${res.restored} 个视频`, 'ok');
      } catch (e) { UI.toast(e.message, 'error'); }
    });
  }

  /* ================= 标签管理 ================= */
  async function tags() {
    const el = document.getElementById('view');
    const counts = St.tagCounts();
    // 标签目录只列用户手动建的标签；「发射 N 次」由发射自动生成，不在这里主动出现
    const userTags = St.userTags();
    const tagList = userTags.slice().sort((a, b) => (counts.get(b.id) || 0) - (counts.get(a.id) || 0) || a.name.localeCompare(b.name, 'zh-CN'));
    // 每个标签取前 6 个视频做缩略预览，点缩略图直接进播放页
    const previewOf = (tagId, limit) => {
      const out = [];
      for (const v of St.videos) {
        if (out.length >= limit) break;
        if ((St.tagStore.assignments[v.id] || []).includes(tagId)) out.push(v);
      }
      return out;
    };
    el.innerHTML = `
      <div class="page-head">
        <div>
          <h1 class="page-title">${icon('tag', 20)}标签管理</h1>
          <p class="page-sub">标签是纯自定义数据，独立于刮削信息。共 ${userTags.length} 个标签 · 左侧边栏可直接按标签筛选视频库。</p>
        </div>
        <div class="row">
          <button class="btn primary" id="tg-new">${icon('plus')}新建标签</button>
        </div>
      </div>
      <div class="panel-list">
        ${tagList.length ? tagList.map((t) => {
          const previews = previewOf(t.id, 6);
          return `<div class="tag-row">
            <span class="tag-swatch" style="background:${esc(t.color || Util.colorFor(t.name))}"></span>
            <div class="tag-info">
              <span class="tag-name" data-tagname="${t.id}" title="查看该标签下的视频">${esc(t.name)}</span>
              <span class="tag-count">${counts.get(t.id) || 0} 个视频</span>
            </div>
            <div class="tag-strip">
              ${previews.map((v) => {
                const poster = St.metaOf(v.id);
                const src = poster && poster.posterFile ? `/api/videos/${v.id}/poster` : `/api/videos/${v.id}/thumb?size=480`;
                return `<img src="${src}" alt="" loading="lazy" data-play="${v.id}" title="${esc(v.fileName)}" onerror="this.classList.add('broken');this.removeAttribute('src')" />`;
              }).join('')}
              ${(counts.get(t.id) || 0) > previews.length ? `<span class="tag-more" data-tagview="${t.id}">+${(counts.get(t.id) || 0) - previews.length}</span>` : ''}
            </div>
            <div style="flex:1"></div>
            <button class="btn sm ghost" data-tagview="${t.id}">${icon('eye')}查看</button>
            <button class="btn sm ghost" data-tagedit="${t.id}">${icon('edit')}重命名</button>
            <button class="btn sm ghost" data-tagcolor="${t.id}">${icon('image')}颜色</button>
            <button class="btn sm danger" data-tagdel="${t.id}">${icon('trash')}删除</button>
          </div>`;
        }).join('') : `<div class="empty">${icon('tag')}<h3>还没有标签</h3><p>标签用于给视频分类，例如「教程」「家庭录像」「待整理」。</p><button class="btn primary" id="tg-new2">${icon('plus')}新建标签</button></div>`}
      </div>`;
    el.querySelectorAll('[data-play]').forEach((img) => img.addEventListener('click', () => App.go('play/' + img.dataset.play)));
    el.querySelectorAll('[data-tagname]').forEach((n) => n.addEventListener('click', () => {
      St.setTagFilter(n.dataset.tagname, false);
      App.go('library');
    }));

    const newTag = async () => {
      const name = await UI.prompt('新建标签', '', '标签名称', '例如：纪录片');
      if (!name) return;
      try {
        await API.createTag(name, Util.colorFor(name));
        await St.reload();
        App.rerender();
      } catch (e) { UI.toast(e.message, 'error'); }
    };
    el.querySelector('#tg-new').addEventListener('click', newTag);
    const n2 = el.querySelector('#tg-new2');
    if (n2) n2.addEventListener('click', newTag);

    el.querySelectorAll('[data-tagview]').forEach((b) => b.addEventListener('click', () => {
      St.setTagFilter(b.dataset.tagview, false);
      App.go('library');
    }));
    el.querySelectorAll('[data-tagedit]').forEach((b) => b.addEventListener('click', async () => {
      const t = St.tagById(b.dataset.tagedit);
      const name = await UI.prompt('重命名标签', t.name, '标签名称');
      if (!name || name === t.name) return;
      try {
        const res = await API.updateTag(t.id, { name });
        St.patchTag(t.id, { name: res.tag.name });
        App.rerender();
      } catch (e) { UI.toast(e.message, 'error'); }
    }));
    el.querySelectorAll('[data-tagcolor]').forEach((b) => b.addEventListener('click', () => {
      const t = St.tagById(b.dataset.tagcolor);
      const palette = ['#6c8cff', '#9d6cff', '#34d399', '#f5b544', '#ff5f6d', '#22d3ee', '#f472b6', '#a3a3a3'];
      UI.modal({
        title: `「${t.name}」的颜色`,
        body: `<div class="row wrap" style="gap:10px">
          ${palette.map((c) => `<button data-c="${c}" style="width:38px;height:38px;border-radius:10px;background:${c};border:2px solid ${t.color === c ? 'var(--text)' : 'transparent'}"></button>`).join('')}
        </div>`,
        actions: [{ label: '取消' }],
        onMount: (api) => {
          api.overlay.querySelectorAll('[data-c]').forEach((btn) => btn.addEventListener('click', async () => {
            await API.updateTag(t.id, { color: btn.dataset.c });
            St.patchTag(t.id, { color: btn.dataset.c });
            api.close();
            App.rerender();
          }));
        },
      });
    }));
    el.querySelectorAll('[data-tagdel]').forEach((b) => b.addEventListener('click', async () => {
      const t = St.tagById(b.dataset.tagdel);
      const ok = await UI.confirm('删除标签', `删除「${esc(t.name)}」后，它会被从所有视频上移除，但视频文件和刮削数据都不受影响。`, '删除', true);
      if (!ok) return;
      await API.deleteTag(t.id);
      St.dropTag(t.id);
      App.rerender();
      UI.toast('标签已删除', 'ok');
    }));
  }

  /* ================= 刮削源 ================= */
  const FIELD_LABELS = {
    title: '标题', originalTitle: '原名', year: '年份', plot: '简介',
    poster: '海报', rating: '评分', genres: '类型', link: '详情链接',
  };
  const JSON_PATHS = {
    title: 'title', originalTitle: 'original_title', year: 'release_date',
    plot: 'overview', poster: 'poster_path', rating: 'vote_average', genres: 'genres', link: 'id',
  };

  function sources() {
    const el = document.getElementById('view');
    const st = St.settings || {};
    el.innerHTML = `
      <div class="page-head">
        <div>
          <h1 class="page-title">${icon('sparkles', 20)}刮削</h1>
          <p class="page-sub">粘贴一个影视站点的网址就行：会自动找站内搜索、识别结果列表、海报与简介。只有在你点击刮削时才会联网。</p>
        </div>
        <div class="row">
          <button class="btn ghost" id="sc-manual">${icon('gear')}手动配置</button>
        </div>
      </div>
      <div class="panel" style="margin-bottom:14px">
        <h4>${icon('link')}联网状态
          <span class="badge ${st.proxy && st.proxy !== 'off' ? 'scraped' : 'bucket'}" id="sc-proxy-badge">${esc(proxyLabel(st.proxy))}</span>
        </h4>
        <div class="row" style="gap:8px;flex-wrap:wrap;align-items:center">
          <button class="btn sm" id="sc-proxy-test">${icon('refresh')}测试能否访问刮削站</button>
          <span class="hint" style="margin:0">刮削站（javbus 等）在国内需要走代理，代理不通常见表现是「HTTP 403 / 请求超时」。</span>
        </div>
        <div id="sc-proxy-out" style="margin-top:8px"></div>
      </div>
      <div class="panel" style="margin-bottom:14px">
        <h4>${icon('sparkles')}批量刮削
          <span class="badge bucket" id="sc-batch-badge">未开始</span>
        </h4>
        <div class="row" style="gap:8px;flex-wrap:wrap;align-items:center">
          <select class="select" id="sc-batch-scope" style="width:auto;min-width:216px" title="选择这次要刮削哪些视频">
            <option value="missing">未刮削的视频</option>
            <option value="recent">最近加入的视频</option>
          </select>
          <select class="select" id="sc-batch-days" style="width:auto;min-width:132px;display:none" title="按加入视频库的时间算，与 NEW（未看）标记无关">
            <option value="1">最近 24 小时</option>
            <option value="3">最近 3 天</option>
            <option value="7">最近 7 天</option>
            <option value="30">最近 30 天</option>
          </select>
          <button class="btn primary sm" id="sc-batch-start">${icon('sparkles')}开始刮削</button>
          <button class="btn sm danger" id="sc-batch-stop" style="display:none">${icon('x')}停止</button>
        </div>
        <div class="hint" id="sc-batch-hint" style="margin-top:6px">按文件名里的番号逐个查，自动下载封面并写入标题/女优/片商。每个视频约 1 秒，中途可停。</div>
        <div class="hint" style="margin-top:4px">已经刮削过的视频会自动跳过，不重复联网。要重新刮削某个视频：在视频上点右键 →「刮削影视信息…」。</div>
        <div id="sc-batch-progress" style="margin-top:10px;display:none">
          <div class="batch-bar"><i id="sc-batch-fill"></i></div>
          <div class="hint" id="sc-batch-text" style="margin-top:6px"></div>
          <div class="batch-log" id="sc-batch-log"></div>
        </div>
      </div>
      <div class="panel" style="margin-bottom:14px">
        <h4>${icon('globe')}一键添加刮削源</h4>
        <div class="row" style="gap:8px;flex-wrap:wrap;align-items:center">
          <input class="input grow" id="sc-url" placeholder="粘贴网址，例如 javdb.com 或 https://site.com/search?q={query}" style="min-width:240px" />
          <input class="input" id="sc-sample" placeholder="试搜关键词（可选）" style="width:168px" />
          <button class="btn primary" id="sc-auto">${icon('sparkles')}自动识别并添加</button>
        </div>
        <div class="hint" style="margin-top:8px">站点首页、搜索结果页都可以。想试搜就填一个片名/番号，识别完会顺便验证一次。</div>
        <div id="sc-auto-out" style="margin-top:10px"></div>
      </div>
      <div class="panel-list" id="sc-list"></div>`;

    const listEl = el.querySelector('#sc-list');
    const out = el.querySelector('#sc-auto-out');

    // 批量刮削
    const bScope = el.querySelector('#sc-batch-scope');
    const bDays = el.querySelector('#sc-batch-days');
    const bStart = el.querySelector('#sc-batch-start');
    const bStop = el.querySelector('#sc-batch-stop');
    const bProg = el.querySelector('#sc-batch-progress');
    const bFill = el.querySelector('#sc-batch-fill');
    const bText = el.querySelector('#sc-batch-text');
    const bLog = el.querySelector('#sc-batch-log');
    const bBadge = el.querySelector('#sc-batch-badge');
    const bHint = el.querySelector('#sc-batch-hint');
    let pollTimer = null;
    let counts = null;

    const DAY_LABEL = { 1: '最近 24 小时', 3: '最近 3 天', 7: '最近 7 天', 30: '最近 30 天' };
    const BASE_HINT = '按文件名里的番号逐个查，自动下载封面并写入标题/女优/片商。每个视频约 1 秒，中途可停。';

    const recentCount = () => {
      const map = (counts && counts.recent) || {};
      const n = map[bDays.value];
      return n === undefined ? 0 : n;
    };

    const paintCounts = () => {
      const isRecent = bScope.value === 'recent';
      bDays.style.display = isRecent ? '' : 'none';
      if (counts) {
        const o = bScope.querySelector('option[value="missing"]');
        if (o) o.textContent = `未刮削的视频（${counts.missing || 0}）`;
        const o2 = bScope.querySelector('option[value="recent"]');
        if (o2) o2.textContent = `最近加入的视频（${recentCount()}）`;
        // 时间窗下拉也带上各自的数量
        [...bDays.options].forEach((op) => {
          const map = counts.recent || {};
          const n = map[op.value];
          const base = DAY_LABEL[op.value] || `最近 ${op.value} 天`;
          op.textContent = n === undefined ? base : `${base}（${n}）`;
        });
      }
      const scopeHint = isRecent
        ? `只补${DAY_LABEL[bDays.value] || `最近 ${bDays.value} 天`}加入视频库、且还没刮削过的视频（按入库时间算，与 NEW 标记无关）。`
        : '补齐全库还没刮削过的视频。';
      bHint.textContent = `${scopeHint}　${BASE_HINT}`;
    };

    let daysInited = false;
    const loadCounts = async () => {
      try {
        const r = await API.scrapeBatchPreview();
        counts = r.counts || null;
        // 第一次进来把时间窗设成服务端给的默认值（7 天），之后尊重用户自己的选择
        if (!daysInited && r.defaultDays) { bDays.value = String(r.defaultDays); daysInited = true; }
        paintCounts();
      } catch (e) { /* 数量拿不到不影响刮削，下拉框照常可用 */ }
    };

    bScope.addEventListener('change', paintCounts);
    bDays.addEventListener('change', paintCounts);
    loadCounts();

    /** 跑批期间锁住「开始 / 范围」，跑完（或任务根本没起来）都要解开，避免按钮永久禁用 */
    const setBusy = (running) => {
      bStart.disabled = !!running;
      bScope.disabled = !!running;
      bDays.disabled = !!running;
      bStop.style.display = running ? '' : 'none';
    };

    const paintJob = (job) => {
      if (!job || !job.total) { setBusy(false); return; }
      const pct = Math.round((job.done / job.total) * 100);
      bProg.style.display = '';
      bFill.style.width = pct + '%';
      bBadge.textContent = job.running ? '进行中' : (job.cancelled ? '已停止' : '已完成');
      bBadge.className = 'badge ' + (job.running ? 'scraped' : (job.failed ? 'bucket' : 'scraped'));
      const skipTxt = job.skipped ? ` · 跳过 ${job.skipped}` : '';
      bText.textContent = job.running
        ? `${job.done}/${job.total} · 成功 ${job.ok} · 失败 ${job.failed}${skipTxt}　正在处理 ${job.current || ''}`
        : `结束：共 ${job.total}，成功 ${job.ok}，失败 ${job.failed}${skipTxt}`;
      const logs = (job.log || []).slice().reverse();
      bLog.innerHTML = logs.map((l) => {
        if (l.skipped) {
          return `<div class="batch-log-row skip">
            ${icon('arrowRight', 11)}
            <span class="n">${esc(l.fileName)}</span>
            <span class="t">已刮削过，自动跳过</span>
          </div>`;
        }
        return `<div class="batch-log-row ${l.ok ? 'ok' : 'bad'}">
          ${l.ok ? icon('check', 11) : icon('x', 11)}
          <span class="n">${esc(l.fileName)}</span>
          <span class="t">${esc(l.ok ? (l.code ? l.code + ' ' : '') + (l.title || '') : (l.error || '失败'))}</span>
        </div>`;
      }).join('');
      setBusy(job.running);
    };

    const watchJob = () => {
      if (pollTimer) clearInterval(pollTimer);
      let fails = 0;
      pollTimer = setInterval(async () => {
        try {
          const s = await API.scrapeBatchStatus();
          fails = 0;
          paintJob(s.job);
          if (!s.job.running) {
            clearInterval(pollTimer);
            pollTimer = null;
            await St.reload();
            await loadCounts();
            if (s.job.total) {
              const skipTxt = s.job.skipped ? `，跳过 ${s.job.skipped}` : '';
              UI.toast(`刮削完成：成功 ${s.job.ok}，失败 ${s.job.failed}${skipTxt}`, 'ok', 4000);
            }
          }
        } catch (e) {
          // 连续几次都问不到状态（服务断了等）：别让按钮一直锁着，解锁并告知用户
          fails += 1;
          if (fails >= 4) {
            clearInterval(pollTimer);
            pollTimer = null;
            setBusy(false);
            UI.toast('拿不到刮削进度，已停止刷新；可刷新页面查看结果', 'error', 4000);
          }
        }
      }, 900);
    };

    const startBatch = async () => {
      const scope = bScope.value;
      const days = Number(bDays.value) || 7;
      // 批量只会补齐没刮过的，不会覆盖任何已有信息，所以不需要确认框，直接开跑
      try {
        const r = await API.scrapeBatch(scope === 'recent' ? { scope, days } : { scope });
        UI.toast(`开始刮削 ${r.total} 个视频（已刮削过的会自动跳过）`, 'ok');
        setBusy(true);
        watchJob();
      } catch (e) { UI.toast(e.message, 'error'); }
    };

    bStart.addEventListener('click', startBatch);
    bStop.addEventListener('click', async () => { await API.scrapeBatchCancel(); UI.toast('正在停止…'); });

    // 进页面时如果后台还在跑，直接接上进度
    API.scrapeBatchStatus().then((s) => {
      if (s.job && s.job.total) {
        paintJob(s.job);
        if (s.job.running) watchJob();
      }
    }).catch(() => {});

    // 联网状态自检
    const proxyOut = el.querySelector('#sc-proxy-out');
    el.querySelector('#sc-proxy-test').addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      btn.disabled = true;
      proxyOut.innerHTML = `<div class="row" style="gap:8px;color:var(--text-dim);font-size:12.5px"><span class="spin" style="width:13px;height:13px"></span>正在请求刮削站…</div>`;
      try {
        const r = await API.netTest(st.proxy);
        proxyOut.innerHTML = r.ok
          ? `<div class="autoresult"><div class="autoresult-head">${icon('check', 15)}<b>可以正常访问</b>
              <span class="badge scraped">${esc(r.proxy || '直连')}</span>
              <span class="badge">${esc(String(r.ms))}ms</span>
              <span class="badge">HTTP ${esc(String(r.status))}</span></div>
             <div class="autoresult-url">${esc(r.target || '')}　${esc(r.title || '')}</div></div>`
          : `<div class="autoresult"><div class="autoresult-head">${icon('x', 15)}<b>访问失败</b>
              <span class="badge bucket">${esc(r.proxy || '直连')}</span></div>
             <div class="autoresult-url">${esc(r.error || '未知错误')}</div>
             <div class="hint" style="margin-top:6px">如果是超时或 403：请确认代理软件（Clash / v2ray）已开启系统代理，或在「设置 → 网络」里手动填写代理端口。</div></div>`;
      } catch (e) {
        proxyOut.innerHTML = `<div class="hint" style="color:var(--danger)">${esc(e.message)}</div>`;
      } finally { btn.disabled = false; }
    });

    function listHtml() {
      const list = St.sources;
      const typeMeta = {
        javbus: { label: '番号·内置', icon: 'sparkles' },
        javdb: { label: 'JavDB·内置', icon: 'sparkles' },
        javlibrary: { label: 'JavLibrary·内置', icon: 'globe' },
        metatube: { label: 'Metatube', icon: 'drive' },
        json: { label: 'JSON', icon: 'database' },
        html: { label: '网页', icon: 'globe' },
      };
      if (!list.length) {
        return `<div class="empty">${icon('globe')}<h3>还没有刮削源</h3><p>在上面粘贴一个你常用的影视站点网址即可，不用配任何选择器。</p></div>`;
      }
      return list.map((s, i) => {
        const tm = typeMeta[s.type] || typeMeta.html;
        const builtinAddr = { javbus: 'javbus.com', javdb: 'javdb.com', javlibrary: 'javlibrary.com' };
        const addr = builtinAddr[s.type] || (s.type === 'metatube' ? (s.baseUrl || '未填服务地址') : (s.searchUrl || '未配置检索地址'));
        return `
        <div class="item${s.enabled ? '' : ' dim'}">
          <span class="order-num">${i + 1}</span>
          <div class="item-ico">${icon(tm.icon)}</div>
          <div class="item-main">
            <b>${esc(s.name || '刮削源')}
              <span class="badge bucket">${tm.label}</span>
              ${s.auto ? '<span class="badge scraped">自动识别</span>' : ''}
              ${s.enabled ? '' : '<span class="badge bucket">已停用</span>'}
            </b>
            <span>${esc(addr)}</span>
            ${s.note ? `<span style="color:var(--text-mute)">${esc(s.note)}</span>` : ''}
          </div>
          <div class="item-side">
            <button class="btn icon sm ghost" data-up="${s.id}" title="上移" ${i === 0 ? 'disabled' : ''}>${icon('arrowUp')}</button>
            <button class="btn icon sm ghost" data-down="${s.id}" title="下移" ${i === list.length - 1 ? 'disabled' : ''}>${icon('arrowDown')}</button>
            <button class="btn sm" data-test="${s.id}">${icon('search')}测试</button>
            <button class="btn sm ghost" data-edit="${s.id}">${icon('edit')}编辑</button>
            <button class="btn icon sm ghost" data-toggle="${s.id}" title="${s.enabled ? '停用' : '启用'}">${icon(s.enabled ? 'eye' : 'eyeOff')}</button>
            <button class="btn icon sm ghost" data-del="${s.id}" title="删除">${icon('trash')}</button>
          </div>
        </div>`;
      }).join('');
    }

    function bindList() {
      listEl.querySelectorAll('[data-toggle]').forEach((b) => b.addEventListener('click', async () => {
        const s = St.sources.find((x) => x.id === b.dataset.toggle);
        await API.updateSource(s.id, { enabled: !s.enabled });
        await St.reload();
        listEl.innerHTML = listHtml();
        bindList();
      }));
      listEl.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => {
        const s = St.sources.find((x) => x.id === b.dataset.del);
        if (!(await UI.confirm('删除刮削源', `确定删除「${esc(s.name)}」？已刮削的数据不受影响。`, '删除', true))) return;
        await API.deleteSource(s.id);
        await St.reload();
        listEl.innerHTML = listHtml();
        bindList();
      }));
      listEl.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => {
        sourceEditor(St.sources.find((x) => x.id === b.dataset.edit));
      }));
      listEl.querySelectorAll('[data-test]').forEach((b) => b.addEventListener('click', () => testSource(St.sources.find((x) => x.id === b.dataset.test))));
      const move = async (id, dir) => {
        const ids = St.sources.map((s) => s.id);
        const i = ids.indexOf(id);
        const j = i + dir;
        if (j < 0 || j >= ids.length) return;
        [ids[i], ids[j]] = [ids[j], ids[i]];
        await API.reorderSources(ids);
        await St.reload();
        listEl.innerHTML = listHtml();
        bindList();
      };
      listEl.querySelectorAll('[data-up]').forEach((b) => b.addEventListener('click', () => move(b.dataset.up, -1)));
      listEl.querySelectorAll('[data-down]').forEach((b) => b.addEventListener('click', () => move(b.dataset.down, 1)));
    }
    listEl.innerHTML = listHtml();
    bindList();

    el.querySelector('#sc-manual').addEventListener('click', () => sourceEditor(null));

    const urlInput = el.querySelector('#sc-url');
    const sampleInput = el.querySelector('#sc-sample');
    const autoBtn = el.querySelector('#sc-auto');
    const runAuto = async () => {
      const url = urlInput.value.trim();
      if (!url) { urlInput.focus(); return; }
      out.innerHTML = `<div class="row" style="gap:8px;color:var(--text-dim);font-size:12.5px"><span class="spin" style="width:13px;height:13px"></span>正在打开这个网址、寻找搜索入口并识别列表…</div>`;
      autoBtn.disabled = true;
      try {
        const res = await API.autoSource(url, sampleInput.value.trim(), true);
        const s = res.source || {};
        const fields = Object.keys(s.fields || s.jsonFields || {}).length;
        out.innerHTML = `
          <div class="autoresult">
            <div class="autoresult-head">
              ${icon('check', 15)}
              <b>已添加「${esc(s.name || '刮削源')}」</b>
              <span class="badge bucket">${s.type === 'html' ? '网页' : 'JSON'}</span>
              <span class="badge">识别到 ${fields} 个字段</span>
            </div>
            <div class="autoresult-url">检索地址：${esc(s.searchUrl || '')}</div>
            ${(res.notes || []).length ? `<ul class="autoresult-notes">${res.notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>` : ''}
            ${(res.sample || []).length ? `<div class="autoresult-sample">${res.sample.map((c) => `
              <div class="cand">
                ${c.posterUrl ? `<img src="${esc(c.posterUrl)}" loading="lazy" onerror="this.style.visibility='hidden'" />` : '<div style="width:52px;aspect-ratio:2/3;border-radius:6px;background:var(--panel-3);flex:0 0 auto"></div>'}
                <div class="ci"><b>${esc(c.title)}${c.year ? ` <span style="color:var(--text-mute);font-weight:400">(${esc(c.year)})</span>` : ''}</b>
                  <span class="src">${c.rating ? '★ ' + esc(c.rating) : '试搜结果'}</span></div>
              </div>`).join('')}</div>` : ''}
            <div class="row" style="margin-top:10px;gap:8px">
              <button class="btn sm" id="sc-auto-edit">${icon('edit')}微调配置</button>
              <button class="btn sm ghost" id="sc-auto-again">${icon('refresh')}换个网址重试</button>
            </div>
          </div>`;
        await St.reload();
        listEl.innerHTML = listHtml();
        bindList();
        const edit = out.querySelector('#sc-auto-edit');
        if (edit) edit.addEventListener('click', () => {
          const created = St.sources.find((x) => x.id === (res.source && res.source.id)) || St.sources[St.sources.length - 1];
          if (created) sourceEditor(created);
        });
        const again = out.querySelector('#sc-auto-again');
        if (again) again.addEventListener('click', () => { out.innerHTML = ''; urlInput.value = ''; urlInput.focus(); });
        UI.toast('已添加刮削源，可以直接去刮削了', 'ok');
        urlInput.value = '';
      } catch (e) {
        out.innerHTML = `<div class="autoresult error">${icon('info', 15)}<div>
          <b>没能自动识别</b>
          <p>${esc(e.message)}</p>
          <p style="color:var(--text-mute)">可以试试点开这个站点的搜索结果页，把地址栏里的地址粘进来；或者点右上角「手动配置」。</p>
        </div></div>`;
      } finally {
        autoBtn.disabled = false;
      }
    };
    autoBtn.addEventListener('click', runAuto);
    urlInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') runAuto(); });
    sampleInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') runAuto(); });
  }

  function sourceEditor(source) {
    const isNew = !source;
    const s = source || {
      id: '', name: '', enabled: true, type: 'json', apiKey: '',
      searchUrl: '', detailUrl: '', fetchDetail: false, itemPath: 'results[*]',
      jsonFields: { ...JSON_PATHS }, itemSelector: '', fields: {}, posterBase: '', headers: '', note: '',
    };
    const js = s.jsonFields || {};
    const fs2 = s.fields || {};
    const fieldStr = (key) => {
      const v = fs2[key];
      if (!v) return '';
      if (typeof v === 'string') return v;
      return (v.sel || '') + (v.attr ? '@' + v.attr : '');
    };
    // 过完 Cloudflare 拿到的登录态，跟着源一起保存
    let cfState = { cookie: s.cookie || '', userAgent: s.userAgent || '' };
    const body = `
      <div class="row">
        <div class="field grow"><label>名称</label><input class="input" id="f-name" value="${esc(s.name)}" placeholder="例如：TMDB 中文" /></div>
        <div class="field" style="width:150px"><label>类型</label>
          <select class="select" id="f-type">
            <option value="javbus"${s.type === 'javbus' ? ' selected' : ''}>JavBus 番号（内置）</option>
            <option value="javdb"${s.type === 'javdb' ? ' selected' : ''}>JavDB 番号（内置，含样张）</option>
            <option value="javlibrary"${s.type === 'javlibrary' ? ' selected' : ''}>JavLibrary 番号（内置）</option>
            <option value="metatube"${s.type === 'metatube' ? ' selected' : ''}>Metatube 服务</option>
            <option value="json"${s.type === 'json' ? ' selected' : ''}>JSON API</option>
            <option value="html"${s.type === 'html' ? ' selected' : ''}>HTML 页面</option>
          </select>
        </div>
        <div class="field" style="width:96px"><label>启用</label>
          <button class="switch ${s.enabled ? 'on' : ''}" id="f-enabled" style="margin-top:7px"></button>
        </div>
      </div>
      <div class="field"><label>检索地址（<span class="code">{query}</span> 会替换为关键词）</label>
        <input class="input" id="f-url" value="${esc(s.searchUrl)}" placeholder="https://api.example.com/search?q={query}" /></div>
      <div class="row">
        <div class="field grow"><label>API Key（可选，用 <span class="code">{key}</span> 引用）</label>
          <input class="input" id="f-key" value="${esc(s.apiKey || '')}" placeholder="留空表示不需要" /></div>
        <div class="field grow"><label>海报地址前缀（可选）</label>
          <input class="input" id="f-posterbase" value="${esc(s.posterBase || '')}" placeholder="https://image.tmdb.org/t/p/w500" /></div>
      </div>
      <div class="field"><label>请求头（可选，每行一个 Key: Value）</label>
        <textarea class="textarea" id="f-headers" style="min-height:56px" placeholder="User-Agent: Mozilla/5.0">${esc(s.headers || '')}</textarea></div>
      <div id="f-jb" ${s.type === 'javbus' ? '' : 'style="display:none"'}>
        <div class="hint">内置源，无需配置。按文件名里的番号（如 <span class="code">XRLE-028</span>）搜索，
          取标题、封面、女优、类型、片商、发行日期。该站必须走代理，请到「设置 → 网络」确认代理可用。</div>
      </div>
      <div id="f-jd" ${s.type === 'javdb' ? '' : 'style="display:none"'}>
        <div class="hint">内置源，无需配置。按文件名里的番号（如 <span class="code">XRLE-028</span>）搜索，
          取标题、封面、评分、女优、类型、片商、发行日期，并顺带下载详情页的<b>样张预览图</b>（存到存档目录的 samples 子目录）。
          该站必须走代理，请到「设置 → 网络」确认代理可用。</div>
        <div class="row" style="margin-top:8px;align-items:center;gap:8px">
          <button class="btn sm" id="f-cf" data-domain="javdb.com" data-url="https://javdb.com/">${icon('globe')}过 Cloudflare 验证</button>
          <span class="hint" style="margin:0" id="f-cf-state">${s.cookie ? '已保存登录状态（失效时再点一次）' : '6 小时内被拦截过？点这里手动过验证，Cookie 会自动保存'}</span>
        </div>
      </div>
      <div id="f-jl" ${s.type === 'javlibrary' ? '' : 'style="display:none"'}>
        <div class="hint">内置源，备用。按番号检索 JavLibrary，取标题、封面、女优、发行日期；该站没有样张。
          同样是境外站点，需要代理。</div>
        <div class="row" style="margin-top:8px;align-items:center;gap:8px">
          <button class="btn sm" id="f-cf2" data-domain="javlibrary.com" data-url="https://www.javlibrary.com/cn/">${icon('globe')}过验证（备用）</button>
          <span class="hint" style="margin:0" id="f-cf-state2">${s.cookie ? '已保存登录状态' : '取不到结果时点这里'}</span>
        </div>
      </div>
      <div id="f-mt" ${s.type === 'metatube' ? '' : 'style="display:none"'}>
        <div class="row">
          <div class="field grow"><label>服务地址</label>
            <input class="input" id="f-baseurl" value="${esc(s.baseUrl || '')}" placeholder="http://127.0.0.1:8888" /></div>
          <div class="field grow"><label>Token（启动时 -token 设置的值，可留空）</label>
            <input class="input" id="f-token" value="${esc(s.token || '')}" placeholder="留空表示未启用 Token" /></div>
        </div>
        <div class="hint">要先用 Docker 部署 metatube-server，见项目里 <span class="code">deploy/metatube/README.md</span>。
          服务端需要能访问 javbus/javdb，国内环境记得给它配代理。</div>
      </div>
      <div class="divider"></div>
      <div id="f-json" ${s.type === 'html' ? 'style="display:none"' : ''}>
        <div class="field"><label>结果数组路径（用 <span class="code">[*]</span> 表示数组）</label>
          <input class="input" id="f-itempath" value="${esc(s.itemPath || '')}" placeholder="results[*]" /></div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:9px;margin-top:9px">
          ${Object.keys(FIELD_LABELS).map((k) => `<div class="field"><label>${FIELD_LABELS[k]}字段路径</label>
            <input class="input" data-jf="${k}" value="${esc(js[k] || '')}" placeholder="${JSON_PATHS[k] || ''}" /></div>`).join('')}
        </div>
      </div>
      <div id="f-html" ${s.type === 'html' ? '' : 'style="display:none"'}>
        <div class="field"><label>结果条目选择器</label>
          <input class="input" id="f-itemselector" value="${esc(s.itemSelector || '')}" placeholder=".search-item" /></div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:9px;margin-top:9px">
          ${Object.keys(FIELD_LABELS).map((k) => `<div class="field"><label>${FIELD_LABELS[k]}选择器</label>
            <input class="input" data-hf="${k}" value="${esc(fieldStr(k))}" placeholder="${k === 'poster' ? 'img@src' : '.' + k}" /></div>`).join('')}
        </div>
        <div class="hint" style="margin-top:6px">选择器支持 tag / .class / #id / [attr]，用 <span class="code">@属性</span> 取属性值（如 <span class="code">img@src</span>）。</div>
        <div class="row" style="margin-top:10px">
          <div class="field grow"><label>详情页地址（可选，<span class="code">{link}</span> 引用详情链接）</label>
            <input class="input" id="f-detailurl" value="${esc(s.detailUrl || '')}" placeholder="https://site.com/movie/{link}" /></div>
          <div class="field" style="width:140px"><label>进入详情页抓取</label>
            <button class="switch ${s.fetchDetail ? 'on' : ''}" id="f-fetchdetail" style="margin-top:7px"></button></div>
        </div>
      </div>
      <div class="field"><label>备注</label>
        <input class="input" id="f-note" value="${esc(s.note || '')}" placeholder="给自己看的说明" /></div>`;

    UI.modal({
      title: isNew ? '新建刮削源' : '编辑刮削源',
      wide: true,
      body,
      actions: [
        { label: '取消' },
        {
          label: '保存', kind: 'primary',
          onClick: async (close, ov) => {
            const payload = {
              name: ov.querySelector('#f-name').value.trim() || '未命名刮削源',
              enabled: ov.querySelector('#f-enabled').classList.contains('on'),
              type: ov.querySelector('#f-type').value,
              searchUrl: ov.querySelector('#f-url').value.trim(),
              baseUrl: (ov.querySelector('#f-baseurl') || {}).value ? ov.querySelector('#f-baseurl').value.trim() : '',
              token: (ov.querySelector('#f-token') || {}).value ? ov.querySelector('#f-token').value.trim() : '',
              apiKey: ov.querySelector('#f-key').value.trim(),
              posterBase: ov.querySelector('#f-posterbase').value.trim(),
              headers: ov.querySelector('#f-headers').value.trim(),
              itemPath: ov.querySelector('#f-itempath').value.trim(),
              itemSelector: ov.querySelector('#f-itemselector').value.trim(),
              detailUrl: ov.querySelector('#f-detailurl').value.trim(),
              fetchDetail: ov.querySelector('#f-fetchdetail').classList.contains('on'),
              note: ov.querySelector('#f-note').value.trim(),
              cookie: cfState.cookie || '',
              userAgent: cfState.userAgent || '',
              jsonFields: {},
              fields: {},
            };
            ov.querySelectorAll('[data-jf]').forEach((i) => {
              const k = i.dataset.jf;
              const v = i.value.trim();
              if (v) payload.jsonFields[k] = v;
            });
            ov.querySelectorAll('[data-hf]').forEach((i) => {
              const k = i.dataset.hf;
              const v = i.value.trim();
              if (v) payload.fields[k] = v;
            });
            if (payload.type === 'metatube') {
              if (!payload.baseUrl) { UI.toast('请填写 Metatube 服务地址', 'error'); return false; }
              if (!payload.searchUrl) payload.searchUrl = payload.baseUrl;
            } else if (payload.type === 'javbus') {
              if (!payload.searchUrl) payload.searchUrl = 'https://www.javbus.com/search/{query}';
            } else if (payload.type === 'javdb') {
              if (!payload.searchUrl) payload.searchUrl = 'https://javdb.com/search?f=all&q={query}';
            } else if (payload.type === 'javlibrary') {
              if (!payload.searchUrl) payload.searchUrl = 'https://www.javlibrary.com/cn/vl_searchbyid.php?keyword={query}';
            } else if (!payload.searchUrl) { UI.toast('请填写检索地址', 'error'); return false; }
            try {
              if (isNew) await API.createSource(payload);
              else await API.updateSource(s.id, payload);
              await St.reload();
              App.rerender();
              UI.toast('已保存', 'ok');
              return true;
            } catch (e) { UI.toast(e.message, 'error'); return false; }
          },
        },
      ],
      onMount: (api) => {
        const ov = api.overlay;
        const syncType = () => {
          const t = ov.querySelector('#f-type').value;
          const isHtml = t === 'html';
          const isJson = t === 'json';
          ov.querySelector('#f-html').style.display = isHtml ? '' : 'none';
          ov.querySelector('#f-json').style.display = isJson ? '' : 'none';
          ov.querySelector('#f-jb').style.display = t === 'javbus' ? '' : 'none';
          const jd = ov.querySelector('#f-jd'); if (jd) jd.style.display = t === 'javdb' ? '' : 'none';
          const jl = ov.querySelector('#f-jl'); if (jl) jl.style.display = t === 'javlibrary' ? '' : 'none';
          ov.querySelector('#f-mt').style.display = t === 'metatube' ? '' : 'none';
          const urlField = ov.querySelector('#f-url').closest('.field');
          const builtin = t === 'javbus' || t === 'javdb' || t === 'javlibrary';
          if (urlField) urlField.style.display = (builtin || t === 'metatube') ? 'none' : '';
        };
        ov.querySelector('#f-type').addEventListener('change', syncType);
        syncType();
        // 过 Cloudflare：开窗口人工点一次，Cookie 自动收回并保存到源上
        [['#f-cf', '#f-cf-state'], ['#f-cf2', '#f-cf-state2']].forEach(([btnSel, stateSel]) => {
          const btn = ov.querySelector(btnSel);
          if (!btn) return;
          btn.addEventListener('click', async () => {
            // 优先走服务端接口（桌面版主进程会开真窗口，且这条路出了问题日志里能查到）；
            // 老版本客户端没有这个接口时再退回 preload 桥接
            const bridge = (window.Yq && window.Yq.cfLogin) ? window.Yq.cfLogin.bind(window.Yq) : null;
            const payload = { url: btn.dataset.url, domain: btn.dataset.domain, sourceId: s.id };
            const st = ov.querySelector(stateSel);
            const apply = async (res) => {
              if (res && res.ok && res.cookie) {
                cfState = { cookie: res.cookie, userAgent: res.userAgent || '' };
                if (s.id) await API.updateSource(s.id, { cookie: cfState.cookie, userAgent: cfState.userAgent });
                if (st) st.textContent = `已保存 ${res.count || 0} 条 Cookie，点下方「保存」后即可刮削`;
                UI.toast('登录状态已保存', 'ok');
                return true;
              }
              const why = res && (res.detail || res.error || res.reason) ? `（${res.detail || res.error || res.reason}）` : '';
              UI.toast(`没有拿到 Cookie${why}`, 'error');
              if (st) st.textContent = '没拿到 Cookie，可以再点一次';
              return false;
            };

            btn.disabled = true;
            UI.toast('已打开验证窗口，点完验证后会自动关闭并保存');
            try {
              const r = await API.cfLogin(payload);
              if (!r || r.ok === false) { await apply(r || {}); return; }
              // 窗口已开：轮询状态，等它结束（最多 5 分钟）
              if (st) st.textContent = '验证窗口已打开，请在里面完成验证…';
              for (let i = 0; i < 200; i += 1) {
                // eslint-disable-next-line no-await-in-loop
                await new Promise((r2) => setTimeout(r2, 1500));
                // eslint-disable-next-line no-await-in-loop
                const state = await API.cfLoginState();
                if (state && state.busy) continue;
                const done = state && state.result;
                if (!done) { UI.toast('验证窗口已关闭，没有拿到结果', 'error'); return; }
                await apply(done);
                return;
              }
              UI.toast('等待验证超时', 'error');
            } catch (e) {
              // 服务端接口不可用（例如浏览器直开页面）时，退回 preload 桥接再试一次
              if (!bridge) { UI.toast(e.message || '只有桌面版支持这个操作', 'error'); return; }
              try {
                await apply(await bridge(payload));
              } catch (e2) {
                UI.toast(e2.message, 'error');
              }
            } finally {
              btn.disabled = false;
            }
          });
        });
        ['#f-enabled', '#f-fetchdetail'].forEach((sel) => {
          const btn = ov.querySelector(sel);
          if (btn) btn.addEventListener('click', () => btn.classList.toggle('on'));
        });
      },
    });
  }

  async function testSource(source) {
    const query = await UI.prompt('测试刮削源', 'Inception', '搜索关键词', '输入一个片名试试');
    if (!query) return;
    UI.toast('正在测试…');
    try {
      const res = await API.testSource({ source, query });
      if (!res.candidates.length) { UI.toast('没有取到结果，请检查选择器或地址', 'error'); return; }
      UI.modal({
        title: `测试结果（${res.count} 条）`,
        wide: true,
        body: `<div class="panel-list">${res.candidates.map((c) => `
          <div class="cand">
            ${c.posterUrl ? `<img src="${esc(c.posterUrl)}" onerror="this.style.visibility='hidden'" />` : '<div style="width:58px;aspect-ratio:2/3;border-radius:6px;background:var(--panel-3)"></div>'}
            <div class="ci"><b>${esc(c.title)} ${c.year ? `(${esc(c.year)})` : ''}</b>
            <span class="src">${c.rating ? '★ ' + esc(c.rating) + ' · ' : ''}${esc(c.link || '')}</span>
            <p>${esc(c.plot || '（无简介）')}</p></div>
          </div>`).join('')}</div>`,
        actions: [{ label: '关闭' }],
      });
    } catch (e) { UI.toast(e.message, 'error', 5000); }
  }

  /* ================= 设置 ================= */
  function settings() {
    const el = document.getElementById('view');
    const st = St.settings;
    const tools = (St.sys.tools || {});
    el.innerHTML = `
      <div class="page-head">
        <div><h1 class="page-title">${icon('gear', 20)}设置</h1>
        <p class="page-sub">所有设置保存在本地配置文件，布局与筛选状态都会被记住。</p></div>
      </div>
      <div class="panel" style="margin-bottom:12px">
        <h4>${icon('sun')}外观</h4>
        <div class="setting-row">
          <div><div class="t">主题</div><div class="d">深色适合观影环境，浅色适合白天整理，Spotify 风格是内容优先的暗色媒体界面。</div></div>
          <div class="ctl">
            <div class="seg" id="set-theme">
              <button data-v="dark" class="${st.theme === 'dark' ? 'active' : ''}">${icon('moon')}深色</button>
              <button data-v="spotify" class="${st.theme === 'spotify' ? 'active' : ''}">${icon('moon')}Spotify 风格</button>
              <button data-v="light" class="${st.theme === 'light' ? 'active' : ''}">${icon('sun')}浅色</button>
            </div>
          </div>
        </div>
        <div class="setting-row">
          <div><div class="t">默认布局</div><div class="d">视频库的展示方式，切换后会立即生效并记忆。</div></div>
          <div class="ctl">
            <div class="seg" id="set-view">
              <button data-v="grid" class="${st.view === 'grid' ? 'active' : ''}">${icon('grid')}网格</button>
              <button data-v="list" class="${st.view === 'list' ? 'active' : ''}">${icon('list')}列表</button>
            </div>
            <div class="seg" id="set-aspect">
              <button data-v="16:9" class="${st.cardAspect === '16:9' ? 'active' : ''}">16:9</button>
              <button data-v="2:3" class="${st.cardAspect === '2:3' ? 'active' : ''}">海报</button>
            </div>
          </div>
        </div>
        <div class="setting-row">
          <div><div class="t">预览大小</div><div class="d">调整视频卡片的显示尺寸：越小每行放得越多，越大看得越清楚。视频库工具栏也有同一个滑块。</div></div>
          <div class="ctl">
            <div class="zoom-ctl">
              <span class="zoom-ico">${icon('grid', 12)}</span>
              <input type="range" id="set-size" min="${St.CARD_W_MIN}" max="${St.CARD_W_MAX}" step="2" value="${St.cardWidth()}" />
              <span class="zoom-ico">${icon('grid', 17)}</span>
              <span class="zoom-val" id="set-size-val">${St.effectiveCardWidth()}px</span>
            </div>
            <button class="btn sm ghost" id="set-size-reset">默认</button>
          </div>
        </div>
      </div>
      <div class="panel" style="margin-bottom:12px">
        <h4>${icon('sort')}浏览与排序</h4>
        <div class="setting-row">
          <div><div class="t">默认排序</div><div class="d">视频库工具栏也可以随时切换。选「随机排布」时每次打开软件都会重新打乱；同一批浏览中顺序固定，重新选一次就是再换一批。</div></div>
          <div class="ctl"><select class="select" id="set-sort" style="width:170px">
            ${St.SORT_OPTIONS.map((o) => `<option value="${o.value}"${st.sort === o.value ? ' selected' : ''}>${o.label}</option>`).join('')}
          </select></div>
        </div>
        <div class="setting-row">
          <div><div class="t">新视频高亮并置顶</div><div class="d">扫描到的新片会以 NEW 标记并排在列表最前，播放或标记已看后自动取消。随机排布时不置顶，否则每天看到的头几部永远一样。</div></div>
          <div class="ctl"><button class="switch ${st.pinNew ? 'on' : ''}" id="set-pinnew"></button></div>
        </div>
        <div class="setting-row">
          <div><div class="t">扫描深度</div><div class="d">递归扫描子文件夹的最大层级，过深可能较慢。</div></div>
          <div class="ctl"><select class="select" id="set-depth" style="width:110px">
            ${[2, 3, 4, 5, 6, 8].map((n) => `<option value="${n}"${Number(st.scanDepth) === n ? ' selected' : ''}>${n} 层</option>`).join('')}
          </select></div>
        </div>
        <div class="setting-row">
          <div><div class="t">自动扫描新增视频</div><div class="d">往已添加的文件夹里放入新视频时自动入库，不用再手动点「扫描全部」。右键隐藏过的视频不会被自动加回，只有手动扫描才会恢复。</div></div>
          <div class="ctl"><button class="switch ${st.autoScan !== false ? 'on' : ''}" id="set-autoscan" title="开关自动扫描"></button></div>
        </div>
        <div class="setting-row">
          <div><div class="t">自动扫描间隔</div><div class="d">文件系统事件会立即触发扫描，这里是兜底的定时检查间隔；目录很大或在网络盘上时可调大一些。</div></div>
          <div class="ctl"><select class="select" id="set-autoscan-interval" style="width:110px">
            ${[5, 10, 20, 30, 60].map((n) => `<option value="${n}"${Number(st.autoScanInterval || 10) === n ? ' selected' : ''}>${n} 秒</option>`).join('')}
          </select></div>
        </div>
      </div>
      <div class="panel" style="margin-bottom:12px">
        <h4>${icon('link')}网络（刮削出网）</h4>
        <div class="setting-row">
          <div><div class="t">代理</div><div class="d">javbus 等刮削站在国内需要走代理。默认「自动探测」会依次尝试本机 Clash / v2ray 的常见端口（7897、7890、10809…）；也可以直接填 <span class="code">127.0.0.1:7897</span>，填「直连」表示不走代理。</div></div>
          <div class="ctl">
            <input class="input" id="set-proxy" value="${esc(st.proxy || 'auto')}" style="width:170px" placeholder="auto / off / 127.0.0.1:7897" />
            <button class="btn sm" id="set-proxy-detect">${icon('search')}探测</button>
            <button class="btn sm primary" id="set-proxy-test">${icon('refresh')}测试</button>
          </div>
        </div>
        <div id="set-proxy-out" style="padding:0 0 12px"></div>
      </div>
      <div class="panel" style="margin-bottom:12px">
        <h4>${icon('play')}解码与播放流畅度</h4>
        <div class="setting-row">
          <div><div class="t">解码引擎</div><div class="d">
            参考 PotPlayer 的硬解思路：优先用显卡实时转码，CPU 占用低很多。HEVC / MKV 这类需要实时转码的长片，卡顿多半出在这里。
            本机检测：<span id="dec-caps" style="color:var(--text-dim)">检测中…</span>
          </div></div>
          <div class="ctl"><select class="select" id="set-decode" style="width:210px">
            <option value="auto"${(st.decode || 'auto') === 'auto' ? ' selected' : ''}>自动（有硬件就用）</option>
            <option value="hw"${st.decode === 'hw' ? ' selected' : ''}>硬件解码 + 硬件编码</option>
            <option value="sw"${st.decode === 'sw' ? ' selected' : ''}>纯软件解码 / 编码</option>
          </select></div>
        </div>
        <div class="setting-row">
          <div><div class="t">性能模式</div><div class="d">流畅优先最省资源（画质略降），画质优先编码更慢但更清晰。硬件编码下三者差别很小。</div></div>
          <div class="ctl"><select class="select" id="set-perfmode" style="width:210px">
            <option value="fast"${st.perfMode === 'fast' ? ' selected' : ''}>流畅优先</option>
            <option value="balanced"${!st.perfMode || st.perfMode === 'balanced' ? ' selected' : ''}>平衡（推荐）</option>
            <option value="quality"${st.perfMode === 'quality' ? ' selected' : ''}>画质优先</option>
          </select></div>
        </div>
        <div class="setting-row">
          <div><div class="t">预缓冲</div><div class="d">提前下载多少秒再播。越大越抗卡，代价是起播稍慢、内存占用更多。</div></div>
          <div class="ctl"><select class="select" id="set-ahead" style="width:210px">
            ${[30, 45, 60, 90, 120].map((n) => `<option value="${n}"${Number(st.bufferAhead || 60) === n ? ' selected' : ''}>${n} 秒</option>`).join('')}
          </select></div>
        </div>
        <div class="setting-row">
          <div><div class="t">分段长度</div><div class="d">每段多少秒。段越短跳转越跟手，段越长请求越少、缓冲更稳。</div></div>
          <div class="ctl"><select class="select" id="set-segdur" style="width:210px">
            ${[10, 15, 20, 30].map((n) => `<option value="${n}"${Number(st.segDur || 20) === n ? ' selected' : ''}>${n} 秒</option>`).join('')}
          </select></div>
        </div>
        <div class="setting-row">
          <div><div class="t">转码测速</div><div class="d">用库里一个需要转码的视频试跑一段，看当前设置能达到几倍速（大于 1.0 就能跟得上播放）。</div></div>
          <div class="ctl"><button class="btn sm" id="set-bench">${icon('refresh')}测速</button></div>
        </div>
        <div id="set-bench-out" style="padding:0 0 12px"></div>
      </div>
      <div class="panel" style="margin-bottom:12px">
        <h4>${icon('play')}播放</h4>
        <div class="setting-row">
          <div><div class="t">默认外部播放器</div><div class="d">右键视频 →「用其他播放器打开」时默认使用它，播放页的「用播放器打开」按钮也用它。</div></div>
          <div class="ctl"><select class="select" id="set-player" style="width:190px">
            ${(St.players || []).map((p) => `<option value="${esc(p.id)}"${(st.defaultPlayer || 'system') === p.id ? ' selected' : ''}>${esc(p.name)}</option>`).join('')}
          </select></div>
        </div>
        <div class="setting-row">
          <div><div class="t">本机播放器</div><div class="d">只检测本机已安装的程序，不会联网下载。没找到自己的播放器可以点「添加程序」手动指定 exe。</div></div>
          <div class="ctl"><button class="btn sm" id="set-player-refresh">${icon('refresh')}重新检测</button></div>
        </div>
        <div class="row wrap" style="gap:8px;padding:2px 0 12px">
          ${(St.players || []).map((p) => `<span class="chip" style="padding:5px 10px" title="${esc(p.path || '系统文件关联')}">
            ${p.system ? icon('external', 12) : icon('play', 12)}${esc(p.name)}
            ${p.builtin ? '' : `<button data-rmplayer="${esc(p.id)}" title="移除">${icon('x', 11)}</button>`}
          </span>`).join('') || '<span class="tag-empty">没有检测到常见播放器</span>'}
        </div>
        <div class="setting-row">
          <div><div class="t">添加其他播放器</div><div class="d">点右边的按钮会弹出系统的文件选择框，直接选中播放器程序（.exe）即可，不用自己输路径。绿色版（解压在下载目录里的那种）也能这样加，路径会被完整记住。</div></div>
          <div class="ctl">
            <button class="btn sm" id="set-player-add">${icon('folder')}选择程序…</button>
            <button class="btn sm ghost" id="set-player-manual">手动填路径</button>
          </div>
        </div>
      </div>
      <div class="panel" style="margin-bottom:12px">
        <h4>${icon('database')}存档 · 换版本不丢数据</h4>
        <div class="setting-row">
          <div>
            <div class="t">当前存档位置 <span class="badge bucket" id="arch-badge">读取中</span></div>
            <div class="d" id="arch-path" style="word-break:break-all">正在读取…</div>
            <div class="hint" id="arch-note" style="margin-top:6px"></div>
          </div>
          <div class="ctl"><button class="btn sm" id="arch-open">${icon('external')}打开</button></div>
        </div>
        <div class="setting-row">
          <div><div class="t">更换存档位置</div>
          <div class="d">存档和程序是分开的：升级、覆盖、换 EXE 都不会动到它。默认就在 exe 同一个文件夹（影签存档），也可以放到任意盘。目标为空就整份复制过去；目标里已经有存档就直接接管，绝不覆盖，原位置也保留不删。</div></div>
          <div class="ctl">
            <button class="btn sm" id="arch-pick">${icon('folder')}选择文件夹…</button>
            <button class="btn sm ghost" id="arch-manual">手动填路径</button>
            <button class="btn sm ghost" id="arch-default">恢复默认</button>
          </div>
        </div>
        <div class="setting-row">
          <div><div class="t">备份 / 还原</div>
          <div class="d">每次启动自动留一份轻量备份（只含标签、刮削信息、发射记录等 JSON，保留最近 5 份）。手动备份会连封面、缩略图、头像一起存。任何一份都能一键还原，标签和刮削信息全回来。</div></div>
          <div class="ctl">
            <button class="btn sm primary" id="arch-backup">${icon('database')}立即备份</button>
            <button class="btn sm ghost" id="arch-open-backups">${icon('folder')}备份目录</button>
          </div>
        </div>
        <div id="arch-backups" class="arch-list"></div>
        <div class="setting-row">
          <div><div class="t">找回旧存档</div>
          <div class="d">如果把新版解压到了一个新文件夹、位置文件丢了，点这里扫描附近（同级目录、各盘根目录）的旧存档，找到后点「接管」即可。</div></div>
          <div class="ctl"><button class="btn sm" id="arch-discover">${icon('search')}扫描附近</button></div>
        </div>
        <div id="arch-candidates" class="arch-list"></div>
        <div id="arch-out" style="padding:0 0 12px"></div>
      </div>
      <div class="panel" style="margin-bottom:12px">
        <h4>${icon('database')}数据与运行环境</h4>
        <div class="setting-row">
          <div><div class="t">数据目录</div><div class="d" style="word-break:break-all">${esc(St.sys.dataDir || '')}</div></div>
          <div class="ctl"><button class="btn sm" id="set-open-data">${icon('external')}打开</button></div>
        </div>
        <div class="setting-row">
          <div><div class="t">独立数据文件</div><div class="d">tags.json（自定义标签）、launches.json（发射记录）、meta.json（刮削元数据）分别独立存放，互不影响。</div></div>
          <div class="ctl"><span class="badge bucket">已分离</span></div>
        </div>
        <div class="setting-row">
          <div><div class="t">ffmpeg 转封装</div><div class="d">用于 TS / MKV / AVI 等格式的实时播放与缓存生成。</div></div>
          <div class="ctl"><span class="badge ${tools.ffmpeg ? 'bucket high' : 'missing'}">${tools.ffmpeg ? '已就绪' : '未找到'}</span></div>
        </div>
        <div class="setting-row">
          <div><div class="t">ffprobe 探测</div><div class="d">读取时长、分辨率与编码信息。</div></div>
          <div class="ctl"><span class="badge ${tools.ffprobe ? 'bucket high' : 'missing'}">${tools.ffprobe ? '已就绪' : '未找到'}</span></div>
        </div>
      </div>
      <div class="panel">
        <h4>${icon('info')}关于</h4>
        <div class="kv">
          <dt>名称</dt><dd>影签 · 本地视频标签库 v${esc(St.sys.version || '1.0.0')}</dd>
          <dt>隐私</dt><dd>服务只监听 127.0.0.1，文件不上传；仅在你点击刮削时联网。</dd>
          <dt>快捷键</dt><dd>工具栏「多选」后点击卡片可批量勾选；卡片右键可重命名、改标签、移动文件。</dd>
        </div>
      </div>`;

    const bindSeg = (id, key, cast) => {
      el.querySelectorAll(`#${id} button`).forEach((b) => b.addEventListener('click', () => {
        St.saveSettings({ [key]: cast ? cast(b.dataset.v) : b.dataset.v });
        App.rerender();
        if (window.App && App.updateChrome) App.updateChrome();
      }));
    };
    bindSeg('set-theme', 'theme');
    bindSeg('set-view', 'view');
    bindSeg('set-aspect', 'cardAspect');
    const sizeInput = el.querySelector('#set-size');
    const sizeVal = el.querySelector('#set-size-val');
    if (sizeInput) {
      sizeInput.addEventListener('input', () => {
        St.saveSettings({ cardWidth: Number(sizeInput.value) });
        if (sizeVal) sizeVal.textContent = St.effectiveCardWidth() + 'px';
      });
    }
    const sizeReset = el.querySelector('#set-size-reset');
    if (sizeReset) sizeReset.addEventListener('click', () => {
      St.saveSettings({ cardWidth: St.DEFAULT_SETTINGS.cardWidth });
      App.rerender();
    });
    el.querySelector('#set-sort').addEventListener('change', (e) => {
      if (e.target.value === 'random') St.reshuffle();
      St.saveSettings({ sort: e.target.value });
    });
    el.querySelector('#set-depth').addEventListener('change', (e) => St.saveSettings({ scanDepth: Number(e.target.value) }));
    const autoScanBtn = el.querySelector('#set-autoscan');
    if (autoScanBtn) autoScanBtn.addEventListener('click', (e) => {
      const on = !e.currentTarget.classList.contains('on');
      e.currentTarget.classList.toggle('on', on);
      St.saveSettings({ autoScan: on });
      UI.toast(on ? '自动扫描已开启' : '自动扫描已关闭', 'ok');
    });
    const autoScanInterval = el.querySelector('#set-autoscan-interval');
    if (autoScanInterval) autoScanInterval.addEventListener('change', (e) => St.saveSettings({ autoScanInterval: Number(e.target.value) }));
    el.querySelector('#set-pinnew').addEventListener('click', (e) => {
      const on = !e.currentTarget.classList.contains('on');
      e.currentTarget.classList.toggle('on', on);
      St.saveSettings({ pinNew: on });
    });
    el.querySelector('#set-open-data').addEventListener('click', () => {
      API.openFolder(null, St.sys.dataDir).catch((e) => UI.toast(e.message, 'error'));
    });

    /* --- 网络代理 --- */
    const proxyInput = el.querySelector('#set-proxy');
    const proxyOut = el.querySelector('#set-proxy-out');
    const saveProxy = () => St.saveSettings({ proxy: proxyInput.value.trim() || 'auto' });
    if (proxyInput) {
      proxyInput.addEventListener('change', saveProxy);
      proxyInput.addEventListener('blur', saveProxy);
    }
    el.querySelector('#set-proxy-detect').addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      btn.disabled = true;
      try {
        const r = await API.netDetect();
        if (r.detected) {
          proxyInput.value = r.detected;
          saveProxy();
          proxyOut.innerHTML = `<div class="hint" style="color:var(--ok)">已探测到本机代理：<b>${esc(r.detected)}</b>，已自动填入。</div>`;
        } else {
          proxyOut.innerHTML = `<div class="hint" style="color:var(--danger)">没有探测到本机代理（试过 ${esc((r.candidates || []).join('、'))}）。请确认 Clash / v2ray 已启动，或手动填写端口。</div>`;
        }
      } catch (e) { proxyOut.innerHTML = `<div class="hint" style="color:var(--danger)">${esc(e.message)}</div>`; } finally { btn.disabled = false; }
    });
    el.querySelector('#set-proxy-test').addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      saveProxy();
      btn.disabled = true;
      proxyOut.innerHTML = `<div class="row" style="gap:8px;color:var(--text-dim);font-size:12.5px"><span class="spin" style="width:13px;height:13px"></span>正在测试…</div>`;
      try {
        const r = await API.netTest(proxyInput.value.trim() || 'auto');
        proxyOut.innerHTML = r.ok
          ? `<div class="hint" style="color:var(--ok)">连通正常 · 走 <b>${esc(r.proxy || '直连')}</b> · ${esc(String(r.ms))}ms · HTTP ${esc(String(r.status))}　${esc(r.title || '')}</div>`
          : `<div class="hint" style="color:var(--danger)">连不上：${esc(r.error || '未知错误')}（代理：${esc(r.proxy || '直连')}）</div>`;
      } catch (e) { proxyOut.innerHTML = `<div class="hint" style="color:var(--danger)">${esc(e.message)}</div>`; } finally { btn.disabled = false; }
    });

    /* --- 解码与缓冲 --- */
    const decSel = el.querySelector('#set-decode');
    if (decSel) decSel.addEventListener('change', () => {
      St.saveSettings({ decode: decSel.value });
      UI.toast('解码方式已切换，重新打开视频即生效', 'ok');
    });
    const perfSel = el.querySelector('#set-perfmode');
    if (perfSel) perfSel.addEventListener('change', () => {
      St.saveSettings({ perfMode: perfSel.value });
      UI.toast('性能模式已切换', 'ok');
    });
    const aheadSel = el.querySelector('#set-ahead');
    if (aheadSel) aheadSel.addEventListener('change', () => {
      St.saveSettings({ bufferAhead: Number(aheadSel.value) });
      UI.toast(`预缓冲 ${aheadSel.value} 秒`, 'ok');
    });
    const segSel = el.querySelector('#set-segdur');
    if (segSel) segSel.addEventListener('change', () => {
      St.saveSettings({ segDur: Number(segSel.value) });
      UI.toast(`分段长度 ${segSel.value} 秒，重新播放生效`, 'ok');
    });
    const capsEl = el.querySelector('#dec-caps');
    if (capsEl) {
      API.mediaCaps().then((c) => {
        const label = c.encoderLabel || (c.encoder ? c.encoder : '软件编码 (libx264)');
        const decName = c.decoder || c.decoderAvailable || '';
        const dec = decName
          ? (c.decoder ? `硬解已启用 (${decName})` : `硬解可用 (${decName})`)
          : '本机未检测到硬解';
        capsEl.innerHTML = `<b style="color:${c.encoder ? 'var(--ok)' : 'var(--text-dim)'}">${esc(label)}</b> · ${esc(dec)}`
          + (c.encoder && (St.settings.decode || 'auto') === 'auto' ? ' · 正在使用' : '');
      }).catch(() => { capsEl.textContent = '检测失败（不影响播放，会自动用软件编码）'; });
    }
    const benchBtn = el.querySelector('#set-bench');
    if (benchBtn) benchBtn.addEventListener('click', async () => {
      const out = el.querySelector('#set-bench-out');
      benchBtn.disabled = true;
      out.innerHTML = `<div class="row" style="gap:8px;color:var(--text-dim);font-size:12.5px"><span class="spin" style="width:13px;height:13px"></span>正在试跑 8 秒转码…</div>`;
      try {
        const r = await API.mediaBench(null, 8);
        const good = r.speed >= 1;
        out.innerHTML = `<div class="hint" style="color:${good ? 'var(--ok)' : 'var(--warn, #e5a23c)'}">`
          + `试跑 ${esc(String(r.seconds))} 秒用时 ${esc(String(r.ms))}ms · 约 <b>${esc(String(r.speed))}×</b> 实时 · 编码器 ${esc(r.encoder)}`
          + `<br><span style="color:var(--text-dim)">样本：${esc(r.file || '')}${good ? '　跟得上播放' : '　偏慢，建议改用硬件编码或流畅优先'}</span></div>`;
      } catch (e) {
        out.innerHTML = `<div class="hint" style="color:var(--danger)">测速失败：${esc(e.message)}</div>`;
      } finally { benchBtn.disabled = false; }
    });

    /* --- 播放器 --- */
    const playerSel = el.querySelector('#set-player');
    if (playerSel) playerSel.addEventListener('change', () => St.saveSettings({ defaultPlayer: playerSel.value }));
    const pRefresh = el.querySelector('#set-player-refresh');
    if (pRefresh) pRefresh.addEventListener('click', async () => {
      try {
        const res = await API.players();
        St.players = res.players || [];
        App.rerender();
        UI.toast(`检测到 ${St.players.length} 个可用程序`, 'ok');
      } catch (e) { UI.toast(e.message, 'error'); }
    });
    const addPlayerPath = async (exe) => {
      if (!exe) return;
      const file = String(exe).replace(/\\/g, '/').split('/').pop();
      const base = Util.baseName(file) || file.replace(/\.exe$/i, '');
      const added = await API.addPlayer(base, exe);
      St.players = added.players || [];
      App.rerender();
      UI.toast(`已添加「${base}」`, 'ok');
    };
    const pAdd = el.querySelector('#set-player-add');
    if (pAdd) pAdd.addEventListener('click', async () => {
      const old = pAdd.innerHTML;
      pAdd.disabled = true;
      pAdd.innerHTML = `<span class="spin" style="width:12px;height:12px"></span>请在弹出的窗口里选择…`;
      let exe = '';
      try {
        const res = await API.pickExe('选择播放器程序（PotPlayer / VLC / mpv / MPC 等）');
        exe = res.path;
      } catch (e) {
        if (/没有选择/.test(e.message)) { pAdd.disabled = false; pAdd.innerHTML = old; return; }
        // 系统对话框调不起来时退回手填路径，至少不会卡死在这里
        UI.toast(e.message + '，可以手动填写路径', 'error', 5000);
        const typed = await UI.prompt('填写播放器路径', '', '播放器 exe 的完整路径', '例如 D:\\下载\\PotPlayer\\PotPlayerMini64.exe');
        if (!typed) { pAdd.disabled = false; pAdd.innerHTML = old; return; }
        exe = typed.trim();
      }
      try {
        await addPlayerPath(exe);
      } catch (e) {
        UI.toast(e.message, 'error', 6000);
        pAdd.disabled = false;
        pAdd.innerHTML = old;
      }
    });
    const pAddManual = el.querySelector('#set-player-manual');
    if (pAddManual) pAddManual.addEventListener('click', async () => {
      const typed = await UI.prompt('填写播放器路径', '', '播放器 exe 的完整路径', '例如 D:\\下载\\PotPlayer\\PotPlayerMini64.exe');
      if (!typed) return;
      await addPlayerPath(typed.trim());
    });
    el.querySelectorAll('[data-rmplayer]').forEach((b) => b.addEventListener('click', async () => {
      try {
        const res = await API.removePlayer(b.dataset.rmplayer);
        St.players = res.players || [];
        App.rerender();
        UI.toast('已移除', 'ok');
      } catch (e) { UI.toast(e.message, 'error'); }
    }));
    /* ================= 存档 ================= */
    const archOut = el.querySelector('#arch-out');
    const archPath = el.querySelector('#arch-path');
    const archBadge = el.querySelector('#arch-badge');
    const archNote = el.querySelector('#arch-note');
    const archBackups = el.querySelector('#arch-backups');
    const archCandidates = el.querySelector('#arch-candidates');
    let archData = null;

    const fmtBytes2 = Util.fmtBytes || ((n) => `${(Number(n) / 1048576).toFixed(1)} MB`);
    const fmtTime = (ms) => { try { return new Date(Number(ms) || 0).toLocaleString('zh-CN'); } catch (_) { return ''; } };
    const archMsg = (text, bad) => {
      archOut.innerHTML = `<div class="hint" style="color:${bad ? 'var(--danger)' : 'var(--ok)'}">${esc(text)}</div>`;
    };

    function renderCandidates(items) {
      const list = (items || []).filter((x) => !x.isCurrent);
      if (!list.length) {
        archCandidates.innerHTML = `<div class="arch-sub">附近没有发现别的存档目录。</div>`;
        return;
      }
      archCandidates.innerHTML = `<div class="arch-sub">发现 ${list.length} 处可用存档：</div>` + list.map((x, i) => `
        <div class="arch-item">
          <div class="arch-meta">
            <b>${esc(x.path)}</b>
            <span>${x.videos} 部视频 · ${x.meta} 条刮削信息 · ${x.tags} 个标签 · 约 ${fmtBytes2(x.bytes)}</span>
          </div>
          <div class="arch-actions"><button class="btn sm" data-arch-adopt="${i}">接管</button></div>
        </div>`).join('');
      archCandidates.querySelectorAll('[data-arch-adopt]').forEach((b) => {
        b.addEventListener('click', () => {
          const x = list[Number(b.dataset.archAdopt)];
          setLocation({ path: x.path }, `接管这份存档（${x.videos} 部视频 / ${x.meta} 条刮削信息）？`);
        });
      });
    }

    function renderArchive(d) {
      archData = d;
      archPath.textContent = d.dir || '';
      const srcLabel = { default: '默认', legacy: '旧版目录', pointer: '自定义', env: '环境变量', fallback: '自动避让' }[d.source] || d.source;
      archBadge.textContent = srcLabel + (d.isDefault ? ' · exe 同目录' : ' · 自定义');
      archBadge.className = `badge ${d.writable ? 'bucket high' : 'missing'}`;
      const c = d.counts || {};
      const notes = [
        `已存：${c.videos || 0} 部视频 · ${c.tags || 0} 个标签 · ${c.taggedVideos || 0} 部已打标签 · ${c.meta || 0} 条刮削信息 · ${c.launches || 0} 次发射记录 · 约 ${fmtBytes2(d.bytes || 0)}`,
        `位置文件：${esc(d.pointer || '')}${d.pointerWritable ? '' : '（不可写，升级后要重新指定一次）'}`,
        `程序目录：${esc(d.rootDir || '')} —— 升级时只替换程序文件，存档目录不要删`,
      ];
      if (d.risk) notes.push(`⚠ 这个位置在${esc(d.risk)}里，建议换到普通文件夹`);
      if (d.warning) notes.push(`⚠ ${esc(d.warning)}`);
      if (/^[Cc]:/i.test(d.drive || '')) notes.push('当前存档在系统盘 C:；把程序放到 D 盘等数据盘，存档也会跟着过去，不会在 C 盘堆缓存。');
      archNote.innerHTML = notes.join('<br>');

      const list = d.backups || [];
      archBackups.innerHTML = (list.length ? `<div class="arch-sub">共 ${list.length} 份备份（最新在上）</div>` : '<div class="arch-sub">还没有备份，点「立即备份」创建第一份。</div>')
        + list.map((b) => `
        <div class="arch-item">
          <div class="arch-meta">
            <b>${esc(b.label || b.name)}</b>
            <span>${esc(b.name)} · ${esc(fmtTime(b.createdAt))} · ${b.kind === 'auto' ? '启动自动' : '手动'} · ${b.full ? '完整' : '轻量'} · ${b.files || 0} 个文件</span>
          </div>
          <div class="arch-actions">
            <button class="btn sm" data-arch-restore="${esc(b.name)}">还原</button>
            <button class="btn sm ghost" data-arch-del="${esc(b.name)}" title="删除这份备份">${icon('trash', 12)}</button>
          </div>
        </div>`).join('');
      archBackups.querySelectorAll('[data-arch-restore]').forEach((b) => {
        b.addEventListener('click', async () => {
          const name = b.dataset.archRestore;
          const ok = await UI.confirm('还原存档', `将用「${name}」覆盖当前的标签、刮削信息与发射记录。建议先点「立即备份」保住当前状态。还原后页面会自动刷新数据。`, '确认还原', true);
          if (!ok) return;
          b.disabled = true;
          try {
            const res = await API.archiveRestore(name);
            await St.reload();
            renderArchive(res);
            archMsg(`已从 ${name} 还原 ${res.restoredFiles} 个数据文件`, false);
            UI.toast('存档已还原', 'ok');
          } catch (e) { archMsg(e.message, true); b.disabled = false; }
        });
      });
      archBackups.querySelectorAll('[data-arch-del]').forEach((b) => {
        b.addEventListener('click', async () => {
          const name = b.dataset.archDel;
          const ok = await UI.confirm('删除备份', `只删除备份「${name}」，当前存档不受影响。`, '删除备份', true);
          if (!ok) return;
          try {
            const res = await API.archiveDeleteBackup(name);
            renderArchive({ ...archData, backups: res.backups });
            archMsg(`已删除备份 ${name}`, false);
          } catch (e) { archMsg(e.message, true); }
        });
      });
      if (d.suggestions !== undefined) renderCandidates(d.suggestions);
    }

    async function setLocation(payload, question) {
      const ok = await UI.confirm('更换存档位置', question || '确定更换吗？目标为空就复制当前存档过去；目标已有存档就直接接管，绝不覆盖。原位置的文件不会被删除。', '确定更换');
      if (!ok) return;
      archMsg('正在搬存档，请稍等…', false);
      try {
        const res = await API.archiveSetLocation(payload);
        await St.reload();
        renderArchive(res);
        archMsg(res.message || '存档位置已更新', false);
        UI.toast(res.changed === false ? '存档位置没有变化' : '存档位置已更换', 'ok');
      } catch (e) { archMsg(e.message, true); UI.toast(e.message, 'error', 5000); }
    }

    const refreshArchive = async () => {
      try { renderArchive(await API.archive()); }
      catch (e) { archMsg(e.message, true); }
    };
    refreshArchive();

    el.querySelector('#arch-open').addEventListener('click', () => {
      if (archData && archData.dir) API.openFolder(null, archData.dir).catch((e) => UI.toast(e.message, 'error'));
    });
    el.querySelector('#arch-open-backups').addEventListener('click', () => {
      const p = archData && (archData.backupsDir || (archData.dir ? archData.dir + '\\backups' : ''));
      if (p) API.openFolder(null, p).catch((e) => UI.toast(e.message, 'error'));
    });
    el.querySelector('#arch-pick').addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      const old = btn.innerHTML;
      btn.disabled = true;
      btn.innerHTML = `<span class="spin" style="width:12px;height:12px"></span>请在弹出的窗口里选择…`;
      let dir = '';
      try {
        const res = await API.pickFolder('选择存档保存位置（建议放在 D 盘等数据盘）');
        dir = res.path;
      } catch (e) {
        btn.disabled = false; btn.innerHTML = old;
        if (/没有选择/.test(e.message)) return;
        UI.toast(e.message + '，可以手动填路径', 'error', 5000);
        const typed = await UI.prompt('填写存档位置', archData ? archData.dir : '', '存档目录的完整路径', '例如 D:\\影签存档');
        if (typed) dir = typed.trim();
      }
      btn.disabled = false; btn.innerHTML = old;
      if (dir) await setLocation({ path: dir });
    });
    el.querySelector('#arch-manual').addEventListener('click', async () => {
      const typed = await UI.prompt('填写存档位置', archData ? archData.dir : '', '存档目录的完整路径', '例如 D:\\影签存档');
      if (typed && typed.trim()) await setLocation({ path: typed.trim() });
    });
    el.querySelector('#arch-default').addEventListener('click', () => {
      setLocation({ useDefault: true }, `恢复到默认位置「${esc(archData ? archData.defaultDir : '')}」？当前存档会复制过去，原位置保留。`);
    });
    el.querySelector('#arch-backup').addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      btn.disabled = true;
      archMsg('正在备份…', false);
      try {
        const res = await API.archiveBackup({ full: true });
        await refreshArchive();
        archMsg(`已创建完整备份 ${res.backup.name}（${res.backup.files} 个文件）`, false);
        UI.toast('备份完成', 'ok');
      } catch (e) { archMsg(e.message, true); }
      finally { btn.disabled = false; }
    });
    el.querySelector('#arch-discover').addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      btn.disabled = true;
      archCandidates.innerHTML = '<div class="arch-sub">正在扫描附近的旧存档…</div>';
      try {
        const res = await API.archiveDiscover();
        renderCandidates(res.items || []);
      } catch (e) { archMsg(e.message, true); }
      finally { btn.disabled = false; }
    });
  }

  return { folders, tags, sources, settings, sourceEditor, testSource };
})();
