/* api.js — 与本地服务的通信封装 */
window.API = (function () {
  async function req(method, path, body, options) {
    const opts = { method, headers: {} };
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    // 可选超时：刮削这类可能被慢源拖住的请求，不能无限转圈
    const timeout = (options && options.timeout) || 0;
    let abortTimer = null;
    if (timeout && typeof AbortController !== 'undefined') {
      const ac = new AbortController();
      opts.signal = ac.signal;
      abortTimer = setTimeout(() => ac.abort(), timeout);
    }
    let res;
    try {
      res = await fetch(path, opts);
    } catch (e) {
      if (e && e.name === 'AbortError') throw new Error('等了太久还没结果，已中断。可以再试一次，或在设置里换一个刮削源');
      throw new Error('本地服务未响应，请确认服务仍在运行');
    } finally {
      if (abortTimer) clearTimeout(abortTimer);
    }
    const text = await res.text();
    let data = {};
    if (text) {
      try { data = JSON.parse(text); } catch (e) { throw new Error('服务返回了非 JSON 内容'); }
    }
    if (!res.ok || data.ok === false) {
      // 把响应体挂到 error 上：刮削失败时前端需要 cf / cfList / disabledUsable
      // 这些字段来决定「弹验证窗口」还是「提示启用可用源」
      const err = new Error(data.error || `请求失败（HTTP ${res.status}）`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  return {
    req,
    bootstrap: () => req('GET', '/api/bootstrap'),
    system: () => req('GET', '/api/system'),

    addFolder: (path) => req('POST', '/api/folders', { path }),
    removeFolder: (id) => req('DELETE', `/api/folders/${id}`),
    scanFolder: (id) => req('POST', `/api/folders/${id}/scan`),
    scanAll: () => req('POST', '/api/scan'),
    listDir: (p) => req('GET', `/api/fs/list?path=${encodeURIComponent(p || '')}`),

    patchVideo: (id, patch) => req('PATCH', `/api/videos/${id}`, patch),
    renameVideo: (id, name) => req('POST', `/api/videos/${id}/rename`, { name }),
    moveVideo: (id, targetDir) => req('POST', `/api/videos/${id}/move`, { targetDir }),
    setTags: (id, add, remove) => req('POST', `/api/videos/${id}/tags`, { add, remove }),
    batch: (payload) => req('POST', '/api/videos/batch', payload),
    seeAllNew: () => req('POST', '/api/videos/see-all-new'),
    videoInfo: (id) => req('GET', `/api/videos/${id}/info`),
    playInfo: (id, force) => req('GET', `/api/videos/${id}/play-info${force && force !== 'auto' ? '?force=' + encodeURIComponent(force) : ''}`),
    launches: () => req('GET', '/api/launches'),
    addLaunch: (payload) => req('POST', '/api/launches', payload || {}),
    removeLaunch: (id) => req('DELETE', `/api/launches/${encodeURIComponent(id)}`),
    removeLaunchDay: (day) => req('DELETE', `/api/launches/day/${encodeURIComponent(day)}`),
    clearLaunches: () => req('DELETE', '/api/launches'),
    hiddenVideos: () => req('GET', '/api/videos/hidden'),
    hideVideos: (ids) => req('POST', '/api/videos/hide', { ids }),
    restoreHidden: (ids) => req('POST', '/api/videos/restore-hidden', ids ? { ids } : {}),
    scanStatus: () => req('GET', '/api/scan/status'),
    scanCheck: () => req('POST', '/api/scan/check', {}),
    players: () => req('GET', '/api/players'),
    openWith: (videoId, playerId) => req('POST', '/api/players/open', { videoId, playerId }),
    addPlayer: (name, exePath) => req('POST', '/api/players', { name, path: exePath }),
    removePlayer: (id) => req('DELETE', `/api/players/${id}`),
    refreshThumb: (id) => req('POST', `/api/videos/${id}/thumb/refresh`),
    cacheInfo: (id) => req('GET', `/api/videos/${id}/cache`),
    makeCache: (id) => req('POST', `/api/videos/${id}/cache`),
    dropCache: (id) => req('DELETE', `/api/videos/${id}/cache`),

    createTag: (name, color) => req('POST', '/api/tags', { name, color }),
    updateTag: (id, patch) => req('PATCH', `/api/tags/${id}`, patch),
    deleteTag: (id) => req('DELETE', `/api/tags/${id}`),

    createSource: (payload) => req('POST', '/api/sources', payload),
    updateSource: (id, patch) => req('PATCH', `/api/sources/${id}`, patch),
    deleteSource: (id) => req('DELETE', `/api/sources/${id}`),
    reorderSources: (ids) => req('POST', '/api/sources/reorder', { ids }),
    testSource: (payload) => req('POST', '/api/sources/test', payload),
    autoSource: (url, query, save) => req('POST', '/api/sources/auto', { url, query, save: save !== false }),
    mediaCaps: () => req('GET', '/api/media/caps'),
    mediaBench: (videoId, seconds) => req('POST', '/api/media/bench', { videoId, seconds }),
    netTest: (proxy, url) => req('POST', '/api/net/test', { proxy, url }),
    netDetect: () => req('POST', '/api/net/detect', {}),
    // 桌面端：开窗口过 Cloudflare 验证，返回 cookie / userAgent（可能等上几分钟）
    cfLogin: (payload) => req('POST', '/api/app/cf-login', payload || {}),
    cfLoginState: () => req('GET', '/api/app/cf-login/state'),
    guessCode: (name) => req('POST', '/api/code/guess', { name }),

    pickExe: (title) => req('POST', '/api/dialog/pick-exe', { title }),
    pickFolder: (title) => req('POST', '/api/dialog/pick-folder', { title }),

    scrape: (id, opts) => req('POST', `/api/videos/${id}/scrape`, opts || {}, { timeout: 40000 }),
    scrapeBatch: (opts) => req('POST', '/api/scrape/batch', opts || {}),
    scrapeBatchStatus: () => req('GET', '/api/scrape/batch'),
    scrapeBatchPreview: () => req('GET', '/api/scrape/batch/preview'),
    scrapeBatchCancel: () => req('POST', '/api/scrape/batch/cancel', {}),
    applyMeta: (id, candidate, query) => req('POST', `/api/videos/${id}/apply-meta`, { candidate, query }),
    samples: (id) => req('GET', `/api/videos/${id}/samples`),
    sampleUrl: (id, index) => `/api/videos/${id}/sample/${index}`,


    /* 女优图鉴 */
    actresses: () => req('GET', '/api/actresses'),
    actressAvatarStatus: () => req('GET', '/api/actresses/avatars/status'),
    refreshActressAvatars: (opts) => req('POST', '/api/actresses/avatars/refresh', opts || {}),
    cancelActressAvatars: () => req('POST', '/api/actresses/avatars/cancel', {}),
    setActressAvatar: (name, url) => req('POST', `/api/actresses/${encodeURIComponent(name)}/avatar`, { url }),
    clearActressAvatar: (name) => req('DELETE', `/api/actresses/${encodeURIComponent(name)}/avatar`),

    /* 存档：位置 / 备份 / 还原 / 找回旧存档 */
    archive: () => req('GET', '/api/archive'),
    archiveDiscover: () => req('GET', '/api/archive/discover'),
    archiveSetLocation: (payload) => req('POST', '/api/archive/location', payload || {}),
    archiveBackups: () => req('GET', '/api/archive/backups'),
    archiveBackup: (opts) => req('POST', '/api/archive/backups', opts || { full: true }),
    archiveDeleteBackup: (name) => req('DELETE', `/api/archive/backups/${encodeURIComponent(name)}`),
    archiveRestore: (name) => req('POST', '/api/archive/restore', { name }),

    patchSettings: (patch) => req('PATCH', '/api/settings', patch),
    openFolder: (videoId, path) => req('POST', '/api/open-folder', { videoId, path }),
  };
})();
