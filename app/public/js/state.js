/* state.js — 前端状态与派生数据（标签 / 统计 / 刮削三套数据在此按 videoId 汇合展示） */
window.St = (function () {
  const DEFAULT_SETTINGS = {
    launchTotal: 0,
    theme: 'dark', view: 'grid', cardAspect: '16:9', cardWidth: 258, rowDensity: 'normal',
    sort: 'added-desc', pinNew: true, defaultPlayer: 'system',
    scanDepth: 4, filterTagIds: [], filterFolderId: 'all',
    // 顶部按刮削元数据分类筛选；自定义标签仍由左侧边栏负责
    filterActress: 'all', filterStudio: 'all',
    search: '', density: 'comfortable', showMetaOnCard: true, lastViewedAt: 0,
    volume: 0.5, muted: false,
    autoScan: true, autoScanInterval: 10,
    // mpv 播放器偏好（PotPlayer 风格）：倍速与画面调节，存档记忆
    mpvSpeed: 1,
    mpvHwdec: 'd3d11va',
    videoAdjust: { brightness: 0, contrast: 0, saturation: 0, gamma: 0 },
  };

  const SORT_OPTIONS = [
    { value: 'added-desc', label: '最新加入' },
    { value: 'added-asc', label: '最早加入' },
    { value: 'name-asc', label: '名称 A → Z' },
    { value: 'name-desc', label: '名称 Z → A' },
    { value: 'mtime-desc', label: '修改时间（新）' },
    { value: 'size-desc', label: '文件大小' },
    { value: 'random', label: '随机排布' },
  ];

  /* 随机排布：用「视频 id + 本次会话的 salt」算一个稳定哈希来排序。
   * 这样做的好处是——同一批视频在本次浏览里顺序固定（翻页、切标签回来都不会跳），
   * 而每次重新打开软件 / 刷新页面 salt 会变，首页又换一批新的随机顺序。 */
  function randKey(id, salt) {
    const s = `${id}|${salt}`;
    let h = 2166136261;
    for (let i = 0; i < s.length; i += 1) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  // 卡片宽度范围（16:9 时为宽度；海报比例会按比例缩小）
  const CARD_W_MIN = 150;
  const CARD_W_MAX = 460;

  const S = {
    settings: { ...DEFAULT_SETTINGS },
    folders: [],
    sources: [],
    videos: [],
    tagStore: { tags: [], assignments: {} },
    metaStore: { items: {} },
    players: [],
    sys: {},
    hidden: [],
    ready: false,
    selection: new Set(),
    batch: false,
    route: 'library',
    playerId: null,
    /** 从播放页点标签/女优/片商跳到视频库时，记住来源视频 id，供筛选条「返回播放」用（会话级，不落盘） */
    returnToPlayer: null,
    /** 每个视频手工指定的播放方式：auto | direct | copy | transcode | live */
    playForce: {},
    /** 随机排布的盐：页面加载时生成一次，点「随机排布」时换一次 */
    randomSalt: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
    reshuffle() {
      this.randomSalt = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      return this.randomSalt;
    },
    setPlayForce(id, mode) {
      if (!mode || mode === 'auto') delete this.playForce[id];
      else this.playForce[id] = mode;
      try { sessionStorage.setItem('vt-playforce', JSON.stringify(this.playForce)); } catch (e) {}
      return this.playForce[id] || 'auto';
    },
    getPlayForce(id) {
      const v = this.playForce[id] || 'auto';
      // 默认方案已改为「实时转码」：老会话里手动选的 transcode 与 auto 等价，统一收敛到 auto
      return v === 'transcode' ? 'auto' : v;
    },
    _tagMap: new Map(),
    async reload() {
      const data = await API.bootstrap();
      this.settings = { ...DEFAULT_SETTINGS, ...(data.config.settings || {}) };
      // 老配置里按播放次数排序的选项已移除，回落到一个仍然有效的排序
      if (!SORT_OPTIONS.some((o) => o.value === this.settings.sort)) this.settings.sort = DEFAULT_SETTINGS.sort;
      this.folders = data.config.folders || [];
      this.sources = (data.config.sources || []).slice().sort((a, b) => (a.order || 0) - (b.order || 0));
      this.videos = data.library.videos || [];
      this.tagStore = data.tags || { tags: [], assignments: {} };
      this.tagStore.tags = this.tagStore.tags || [];
      this.tagStore.assignments = this.tagStore.assignments || {};
      this.metaStore = data.meta || { items: {} };
      this.launchTotal = Number(data.launchTotal) || 0;
      this.sys = data.meta_info || {};
      this.hidden = Array.isArray(data.hidden) ? data.hidden : [];
      this.players = data.players || [];
      this.syncTagMap();
      this.ready = true;
      try { localStorage.setItem('vt-theme', this.settings.theme); } catch (e) {}
      return this;
    },

    /* ---------- 标签索引（任何增删改后都必须同步，否则筛选与卡片会漏标签） ---------- */
    syncTagMap() {
      this._tagMap = new Map(this.tagStore.tags.map((t) => [t.id, t]));
      return this._tagMap;
    },
    addTag(tag) {
      if (!tag || !tag.id) return tag;
      const i = this.tagStore.tags.findIndex((t) => t.id === tag.id);
      if (i >= 0) this.tagStore.tags[i] = tag; else this.tagStore.tags.push(tag);
      this._tagMap.set(tag.id, tag);
      return tag;
    },
    patchTag(id, patch) {
      const t = this.tagById(id);
      if (!t) return null;
      Object.assign(t, patch);
      this._tagMap.set(id, t);
      return t;
    },
    dropTag(id) {
      this.tagStore.tags = this.tagStore.tags.filter((t) => t.id !== id);
      this._tagMap.delete(id);
      for (const vid of Object.keys(this.tagStore.assignments)) {
        const next = (this.tagStore.assignments[vid] || []).filter((t) => t !== id);
        if (next.length) this.tagStore.assignments[vid] = next;
        else delete this.tagStore.assignments[vid];
      }
      this.settings.filterTagIds = (this.settings.filterTagIds || []).filter((t) => t !== id);
    },

    /* ---------- 基础取值 ---------- */
    tagName(id) { const t = this.tagById(id); return t ? t.name : ''; },
    tagById(id) {
      if (!id) return null;
      let t = this._tagMap.get(id);
      if (t) return t;
      // 兜底：索引可能因会话内新建标签而滞后，这里回源查找并补进索引
      t = this.tagStore.tags.find((x) => x.id === id) || null;
      if (t) this._tagMap.set(id, t);
      return t;
    },
    tagIdsOf(videoId) { return this.tagStore.assignments[videoId] || []; },
    tagsOf(videoId) { return (this.tagStore.assignments[videoId] || []).map((id) => this.tagById(id)).filter(Boolean); },
    /** 「发射 N 次」是点击发射后自动挂到视频上的系统标签，不属于用户标签目录：
     *  侧边栏标签栏、标签管理、标签选择器、添加标签下拉都只列出手动标签，避免它“主动”出现在标签目录里。 */
    isAutoTag(tag) { return !!(tag && tag.auto === 'launch'); },
    userTags() { return (this.tagStore.tags || []).filter((t) => t.auto !== 'launch'); },
    metaOf(videoId) { return this.metaStore.items[videoId] || null; },
    videoById(id) { return this.videos.find((v) => v.id === id) || null; },

    /* ---------- 女优 / 片商 / 系列分类（读取刮削元数据，兼容不同源的字段名） ---------- */
    /** 从番号里提取系列前缀：XRLE-028 → XRLE、OFJE-233 → OFJE；无番号返回 '' */
    seriesOf(videoId) {
      const m = this.metaStore.items[videoId];
      const code = String((m && (m.code || m.originalTitle)) || '').trim();
      const mt = code.match(/^([A-Za-z]{2,})[-\s]?\d/i);
      return mt ? mt[1].toUpperCase() : '';
    },
    facetNamesOf(videoId, kind) {
      const m = this.metaStore.items[videoId];
      if (!m) return [];
      let vals;
      if (kind === 'actress') vals = m.actresses || m.actress || m.actors || m.cast || [];
      else if (kind === 'series') {
        // 系列优先用刮削数据里的显式字段，没有就从番号前缀推断
        vals = m.series || m.seriesName || m.set || m.collection || '';
        if (!vals || (Array.isArray(vals) && !vals.length)) {
          const s = this.seriesOf(videoId);
          vals = s ? [s] : [];
        }
      } else vals = m.studio || m.label || m.maker || m.publisher || [];
      if (typeof vals === 'string') vals = vals.split(/[、，,;；/|]+/);
      if (!Array.isArray(vals)) vals = [vals];
      const out = [];
      for (const raw of vals) {
        const name = String(raw || '').trim().replace(/\s{2,}/g, ' ');
        if (!name || name.length > 60 || out.includes(name)) continue;
        out.push(name);
      }
      return out;
    },
    facetValues(kind) {
      const map = new Map();
      for (const v of this.videos) {
        for (const name of this.facetNamesOf(v.id, kind)) map.set(name, (map.get(name) || 0) + 1);
      }
      return [...map.entries()]
        .map(([name, count]) => ({ name, count }))
        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-CN'));
    },
    facetNoneCount(kind) {
      return this.videos.filter((v) => !this.facetNamesOf(v.id, kind).length).length;
    },
    displayTitle(video) {
      if (!video) return '';
      if (video.customTitle) return video.customTitle;
      const m = this.metaStore.items[video.id];
      if (m && m.title) return m.title;
      return Util.baseName(video.fileName);
    },
    newCount() { return this.videos.filter((v) => v.isNew && !v.missing).length; },
    tagCounts() {
      const map = new Map();
      const alive = new Set(this.videos.map((v) => v.id));
      for (const [vid, ids] of Object.entries(this.tagStore.assignments)) {
        if (!alive.has(vid)) continue;
        for (const id of ids) map.set(id, (map.get(id) || 0) + 1);
      }
      return map;
    },
    untaggedCount() {
      return this.videos.filter((v) => !(this.tagStore.assignments[v.id] || []).length).length;
    },

    /* ---------- 卡片尺寸 ---------- */
    cardWidth() {
      const n = Number(this.settings.cardWidth);
      if (!n || Number.isNaN(n)) return DEFAULT_SETTINGS.cardWidth;
      return Math.min(CARD_W_MAX, Math.max(CARD_W_MIN, n));
    },
    // 实际渲染用的宽度：海报比例下按视觉面积折算，避免又高又瘦
    effectiveCardWidth() {
      const w = this.cardWidth();
      return this.settings.cardAspect === '2:3' ? Math.round(w * 0.78) : w;
    },
    gridGap() {
      const w = this.cardWidth();
      return w <= 190 ? 10 : w <= 250 ? 14 : w <= 340 ? 16 : 20;
    },
    rowThumbWidth() {
      return Math.round(Math.min(320, Math.max(96, this.cardWidth() * 0.58)));
    },

    /* ---------- 合并行 ---------- */
    rows() {
      return this.videos.map((v) => {
        const meta = this.metaStore.items[v.id] || null;
        const tagIds = this.tagStore.assignments[v.id] || [];
        return {
          v,
          meta,
          tagIds,
          tags: tagIds.map((id) => this.tagById(id)).filter(Boolean),
          title: this.displayTitle(v),
          duration: v.probe && v.probe.ok ? v.probe.duration : 0,
          resolution: v.probe && v.probe.ok && v.probe.height ? `${v.probe.height}p` : '',
        };
      });
    },

    filteredRows() {
      const st = this.settings;
      const q = String(st.search || '').trim().toLowerCase();
      const raw = st.filterTagIds || [];
      const wantUntagged = raw.includes('__untagged__');
      const tagFilter = raw.filter((id) => id !== '__untagged__' && this.tagById(id));
      const folderId = st.filterFolderId || 'all';
      const actress = st.filterActress || 'all';
      const studio = st.filterStudio || 'all';
      let rows = this.rows();

      if (q) {
        rows = rows.filter((r) => {
          const hay = [
            r.title, r.v.fileName, r.v.path,
            r.meta ? r.meta.originalTitle : '',
            r.meta ? (r.meta.genres || []).join(' ') : '',
            this.facetNamesOf(r.v.id, 'actress').join(' '),
            this.facetNamesOf(r.v.id, 'studio').join(' '),
            r.tags.map((t) => t.name).join(' '),
          ].join(' ').toLowerCase();
          return hay.includes(q);
        });
      }
      if (wantUntagged) rows = rows.filter((r) => r.tagIds.length === 0);
      if (tagFilter.length) rows = rows.filter((r) => tagFilter.every((id) => r.tagIds.includes(id)));
      if (folderId !== 'all') rows = rows.filter((r) => r.v.folderId === folderId);
      if (actress !== 'all') rows = rows.filter((r) => {
        const names = this.facetNamesOf(r.v.id, 'actress');
        return actress === '__none__' ? !names.length : names.includes(actress);
      });
      if (studio !== 'all') rows = rows.filter((r) => {
        const names = this.facetNamesOf(r.v.id, 'studio');
        return studio === '__none__' ? !names.length : names.includes(studio);
      });

      const sort = st.sort || 'added-desc';
      const [key, dir] = sort.split('-');

      // 随机排布：打开软件/刷新页面就换一批顺序，本次浏览里保持不变。
      // 这里故意不把新片固定置顶——否则「随机」里永远混着同样的头几部，就不算随机了。
      if (key === 'random') {
        const salt = this.randomSalt;
        rows.sort((a, b) => {
          const av = a.v.missing ? 1 : 0;
          const bv = b.v.missing ? 1 : 0;
          if (av !== bv) return av - bv;
          return randKey(a.v.id, salt) - randKey(b.v.id, salt);
        });
        return rows;
      }

      const mul = dir === 'asc' ? 1 : -1;
      const cmp = {
        added: (a, b) => a.v.addedAt - b.v.addedAt,
        name: (a, b) => String(a.title).localeCompare(String(b.title), 'zh-CN'),
        mtime: (a, b) => a.v.mtime - b.v.mtime,
        size: (a, b) => a.v.size - b.v.size,
      }[key] || ((a, b) => a.v.addedAt - b.v.addedAt);

      rows.sort((a, b) => {
        const av = a.v.missing ? 1 : 0;
        const bv = b.v.missing ? 1 : 0;
        if (av !== bv) return av - bv;
        return cmp(a, b) * mul;
      });

      if (st.pinNew) {
        const fresh = rows.filter((r) => r.v.isNew && !r.v.missing);
        if (fresh.length) {
          const rest = rows.filter((r) => !(r.v.isNew && !r.v.missing));
          rows = fresh.concat(rest);
        }
      }
      return rows;
    },

    /* ---------- 标签筛选（统一入口，侧边栏 / 工具栏 / 卡片标签都走这里） ---------- */
    hasTagFilter(id) { return (this.settings.filterTagIds || []).includes(id); },
    // 单选语义：只留下这个标签；additive=true 时做「与」叠加
    setTagFilter(id, additive) {
      if (id === '__all__') { this.saveSettings({ filterTagIds: [] }); return; }
      if (additive) {
        const set = new Set(this.settings.filterTagIds || []);
        if (set.has(id)) set.delete(id); else set.add(id);
        this.saveSettings({ filterTagIds: [...set] });
        return;
      }
      const only = (this.settings.filterTagIds || []).length === 1 && this.hasTagFilter(id);
      this.saveSettings({ filterTagIds: only ? [] : [id] });
    },
    toggleTagFilter(id) {
      const list = new Set(this.settings.filterTagIds || []);
      if (list.has(id)) list.delete(id); else list.add(id);
      this.saveSettings({ filterTagIds: [...list] });
    },
    clearFilters() {
      this.saveSettings({
        search: '', filterTagIds: [], filterFolderId: 'all',
        filterActress: 'all', filterStudio: 'all',
      });
    },

    saveSettings(patch) {
      this.settings = { ...this.settings, ...patch };
      if (patch.theme) {
        document.documentElement.setAttribute('data-theme', patch.theme);
        try { localStorage.setItem('vt-theme', patch.theme); } catch (e) {}
      }
      clearTimeout(this._saveTimer);
      this._saveTimer = setTimeout(() => {
        API.patchSettings(this.settings).catch((e) => UI.toast(e.message, 'error'));
      }, 260);
    },

    /* ---------- 变更操作（本地乐观更新 + 服务端落盘） ---------- */
    async toggleVideoTag(videoId, tagId) {
      const has = (this.tagStore.assignments[videoId] || []).includes(tagId);
      if (has) await API.setTags(videoId, [], [tagId]);
      else await API.setTags(videoId, [tagId], []);
      const set = new Set(this.tagStore.assignments[videoId] || []);
      if (has) set.delete(tagId); else set.add(tagId);
      if (set.size) this.tagStore.assignments[videoId] = [...set];
      else delete this.tagStore.assignments[videoId];
    },

    async setVideoTagIds(videoId, ids) {
      const before = this.tagStore.assignments[videoId] || [];
      const add = ids.filter((i) => !before.includes(i));
      const remove = before.filter((i) => !ids.includes(i));
      if (!add.length && !remove.length) return;
      await API.setTags(videoId, add, remove);
      if (ids.length) this.tagStore.assignments[videoId] = ids.slice();
      else delete this.tagStore.assignments[videoId];
    },

    async markSeen(videoId, seen) {
      const v = this.videoById(videoId);
      if (!v) return;
      v.isNew = seen === undefined ? false : !seen;
      await API.patchVideo(videoId, { isNew: v.isNew });
    },

    select(id, on) {
      if (on === undefined) {
        if (this.selection.has(id)) this.selection.delete(id); else this.selection.add(id);
      } else if (on) this.selection.add(id);
      else this.selection.delete(id);
    },

    clearSelection() { this.selection.clear(); this.batch = false; },
  };

  // 恢复手工指定的播放方式（同一标签页会话内有效）
  try {
    const f = JSON.parse(sessionStorage.getItem('vt-playforce') || '{}');
    if (f && typeof f === 'object') S.playForce = f;
  } catch (e) {}

  return Object.assign(S, { SORT_OPTIONS, DEFAULT_SETTINGS, CARD_W_MIN, CARD_W_MAX });
})();
