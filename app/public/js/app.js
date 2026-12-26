/* app.js — 路由、导航、启动 */
window.App = (function () {
  const { icon, esc } = Util;
  let current = 'library';
  let currentParam = '';
  let scanRev = null;
  let startupScanShown = false;   // 启动扫描的结果只提示一次

  const NAV_ICONS = {
    library: 'film', folders: 'folder', tags: 'tag', sources: 'globe', settings: 'gear',
  };

  function route() { return current; }

  function parseHash() {
    const raw = (location.hash || '').replace(/^#\/?/, '');
    if (!raw) return { name: 'library', param: '' };
    const [name, param] = raw.split('/');
    const known = ['library', 'folders', 'tags', 'sources', 'settings', 'play'];
    if (!known.includes(name)) return { name: 'library', param: '' };
    return { name, param: param || '' };
  }

  function go(target, force) {
    const hash = '#/' + target;
    // 已经在这一页：直接重画一次（force 与否行为一致，保留参数是为了调用方语义清晰）
    if (location.hash === hash) { render(); return; }
    location.hash = hash;
  }

  function back() {
    if (history.length > 1) history.back();
    else go('library');
  }

  function setNav(name) {
    document.querySelectorAll('.nav-item').forEach((b) => {
      b.classList.toggle('active', b.dataset.route === name || (name === 'play' && b.dataset.route === 'library'));
    });
  }

  function render() {
    const { name, param } = parseHash();
    // 离开视频库前先把滚动位置存下来：下面置 0 的动作会触发 scroll 事件，
    // 等到那时再存就已经是 0 了，退出播放回来就会"跳回最上"。
    if (current === 'library' && name !== 'library' && window.LibraryView && LibraryView.saveScroll) {
      LibraryView.saveScroll();
      // 进入播放时记下视频 id，返回视频库后据此确保它仍在视野内
      if (name === 'play' && window.LibraryView && LibraryView.rememberFocus) {
        LibraryView.rememberFocus(param);
      }
    }
    if (current === 'play' && name !== 'play') PlayerView.destroy();
    current = name;
    currentParam = param;
    setNav(name);
    UI.closeContext();
    const view = document.getElementById('view');
    if (name === 'library') {
      LibraryView.render();
      document.title = '视频库 · 影签';
    } else if (name === 'folders') {
      ManageView.folders();
      document.title = '文件夹管理 · 影签';
    } else if (name === 'tags') {
      ManageView.tags();
      document.title = '标签管理 · 影签';
    } else if (name === 'sources') {
      ManageView.sources();
      document.title = '刮削源配置 · 影签';
    } else if (name === 'settings') {
      ManageView.settings();
      document.title = '设置 · 影签';
    } else if (name === 'play') {
      PlayerView.render(param);
      document.title = '播放 · 影签';
    }
    // 除视频库外都从页首开始看；视频库要接着上次的滚动位置（由 LibraryView 自己恢复）
    if (name !== 'library') view.scrollTop = 0;
  }

  function rerender() {
    if (current === 'play') {
      PlayerView.render(currentParam);
      return;
    }
    render();
  }

  async function scanAll(btn) {
    const fn = async () => {
      try {
        const res = await API.scanAll();
        await St.reload();
        rerender();
        updateChrome();
        const added = res.results.reduce((s, r) => s + (r.added || 0), 0);
        const err = res.results.filter((r) => r.error);
        if (err.length) UI.toast(`扫描完成，新增 ${added} 个；${err.length} 个目录不可访问`, 'error');
        else UI.toast(`扫描完成，新增 ${added} 个视频`, 'ok');
      } catch (e) {
        UI.toast(e.message, 'error');
      }
    };
    if (btn) UI.withBusy(btn, fn);
    else await fn();
  }

  function updateChrome() {
    const countEl = document.getElementById('nav-count');
    if (countEl) countEl.textContent = St.videos.length || '';
    const mini = document.getElementById('mini-stats');
    if (mini) {
      mini.innerHTML = `
        <div class="ms"><b>${St.videos.length}</b><span>视频</span></div>
        <div class="ms"><b>${St.userTags().length}</b><span>标签</span></div>
        <div class="ms"><b>${St.newCount()}</b><span>新片</span></div>
        <div class="ms"><b>${Number(St.launchTotal) || 0}</b><span>发射次数</span></div>`;
    }
    renderTagRail();
    const curTheme = document.documentElement.getAttribute('data-theme') || 'dark';
    const themeLabel = document.querySelector('.theme-label');
    if (themeLabel) {
      themeLabel.textContent = curTheme === 'spotify' ? 'Spotify 风格' : curTheme === 'light' ? '浅色主题' : '深色主题';
    }
    const themeIco = document.querySelector('.theme-ico');
    if (themeIco) {
      themeIco.innerHTML = icon(curTheme === 'light' ? 'sun' : 'moon');
    }
  }

  /* 侧边栏标签速览：点一下就把视频库筛到该标签，Ctrl/⌘ 点可叠加多个 */
  function renderTagRail() {
    const rail = document.getElementById('tag-rail');
    if (!rail) return;
    const counts = St.tagCounts();
    const active = new Set(St.settings.filterTagIds || []);
    // 「发射 N 次」由发射按钮自动生成、挂在视频上，不主动列进侧边栏标签目录
    const tags = St.userTags().slice().sort((a, b) => (counts.get(b.id) || 0) - (counts.get(a.id) || 0) || a.name.localeCompare(b.name, 'zh-CN'));
    const untagged = St.untaggedCount();
    const rows = tags.map((t) => {
      const n = counts.get(t.id) || 0;
      const color = t.color || Util.colorFor(t.name);
      return `<button class="rail-item${active.has(t.id) ? ' active' : ''}" data-rail="${t.id}" title="只看「${esc(t.name)}」· 按住 Ctrl 可叠加">
        <i class="dot" style="background:${esc(color)}"></i>
        <span class="rail-name">${esc(t.name)}</span>
        <em>${n}</em>
      </button>`;
    }).join('');
    rail.innerHTML = `
      <div class="rail-head">
        <span>${icon('tag', 13)}标签</span>
        <button id="rail-manage" title="管理标签">${icon('gear', 12)}</button>
      </div>
      <div class="rail-list">
        <button class="rail-item${active.size === 0 ? ' active' : ''}" data-rail="__all__">
          <i class="dot" style="background:var(--text-mute)"></i><span class="rail-name">全部视频</span><em>${St.videos.length}</em>
        </button>
        ${rows || '<div class="rail-empty">还没有标签<br/>右键视频即可打标签</div>'}
        ${untagged ? `<button class="rail-item${active.has('__untagged__') ? ' active' : ''}" data-rail="__untagged__">
          <i class="dot" style="background:transparent;border:1px dashed var(--text-mute)"></i><span class="rail-name">未打标签</span><em>${untagged}</em>
        </button>` : ''}
      </div>`;
    rail.querySelectorAll('[data-rail]').forEach((b) => b.addEventListener('click', (e) => {
      St.setTagFilter(b.dataset.rail, e.ctrlKey || e.metaKey);
      if (current !== 'library') go('library');
      else LibraryView.render();
    }));
    const manage = rail.querySelector('#rail-manage');
    if (manage) manage.addEventListener('click', () => { if (current === 'play') PlayerView.destroy(); go('tags'); });
  }

  function bindShell() {
    document.querySelectorAll('.nav-item').forEach((btn) => {
      const routeName = btn.dataset.route;
      btn.querySelector('.nav-ico').innerHTML = icon(NAV_ICONS[routeName]);
      btn.addEventListener('click', () => {
        if (current === 'play') PlayerView.destroy();
        go(routeName);
      });
    });
    document.getElementById('theme-toggle').addEventListener('click', () => {
      // 深色 → Spotify 风格 → 浅色 → 深色
      const cur = document.documentElement.getAttribute('data-theme') || 'dark';
      const next = cur === 'dark' ? 'spotify' : cur === 'spotify' ? 'light' : 'dark';
      St.saveSettings({ theme: next });
      updateChrome();
    });
    window.addEventListener('hashchange', render);
    document.addEventListener('keydown', (e) => {
      // 全屏时 Esc 只退出全屏（浏览器自己处理），不要顺手退回视频库
      const inFs = document.fullscreenElement || document.webkitFullscreenElement;
      if (e.key === 'Escape' && current === 'play' && !inFs && !document.querySelector('.overlay')) {
        PlayerView.destroy();
        back();
      }
    });
  }

  /** 自动扫描：服务端发现新片会递增 rev，前端据此静默刷新视频库 */
  async function pollScanStatus() {
    try {
      const s = await API.scanStatus();
      // 启动扫描：服务端每次开程序都会完整扫一遍。这里把结果报一次，
      // 用户才知道它确实扫过了，而不是怀疑自动扫描根本没生效。
      if (!startupScanShown && s.lastStartupAt && Date.now() - s.lastStartupAt < 120000) {
        startupScanShown = true;
        scanRev = s.rev;
        await St.reload();
        if (route() === 'library' || route() === 'folders') rerender();
        updateChrome();
        UI.toast(s.lastStartupAdded ? `启动扫描完成：新增 ${s.lastStartupAdded} 个视频` : '启动扫描完成：没有发现新视频', 'ok', 2400);
        return;
      }
      if (scanRev === null) { scanRev = s.rev; return; }
      if (s.rev === scanRev) return;
      // 播放页 / 弹窗打开时不要打断，等回到浏览页再补上
      const r = route();
      if (r !== 'library' && r !== 'folders') return;
      if (document.querySelector('.overlay')) return;
      await St.reload();
      rerender();
      updateChrome();
      scanRev = s.rev;
      if (s.lastAdded) UI.toast(`自动扫描：新增 ${s.lastAdded} 个视频`, 'ok');
    } catch (e) { /* 服务重启等暂时不可用时忽略 */ }
  }

  async function init() {
    bindShell();
    try {
      await St.reload();
    } catch (e) {
      document.getElementById('view').innerHTML = `<div class="empty">${icon('info')}<h3>无法连接本地服务</h3><p>${esc(e.message)}</p></div>`;
      return;
    }
    if (St.settings.theme) document.documentElement.setAttribute('data-theme', St.settings.theme);
    updateChrome();
    render();
    setInterval(pollScanStatus, 4000);
  }

  return { init, go, back, render, rerender, scanAll, updateChrome, route };
})();

window.addEventListener('DOMContentLoaded', () => App.init());
