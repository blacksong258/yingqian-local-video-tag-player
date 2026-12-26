'use strict';
/**
 * watcher.js — 文件夹自动扫描
 *
 * 双保险机制：
 *   1) fs.watch(recursive) 监听已添加目录，文件一落地就在 1.2 秒防抖后扫描；
 *   2) 定时轮询兜底（默认 10 秒），网络盘 / 不支持递归监听的系统也能发现新片。
 * 自动扫描只负责「新增文件」，不会把右键隐藏过的视频加回来（reviveHidden: false）。
 * 全程只读文件系统，绝不移动、改名或删除用户的视频。
 */
const fs = require('fs');
const path = require('path');
const scanner = require('./scanner');
const { DEFAULT_SETTINGS } = require('./store');
const diag = require('./log').line;

const DEBOUNCE_MS = 1200;

class Watcher {
  constructor(store) {
    this.store = store;
    this.watchers = new Map();       // folderId -> { path, watcher }
    this.debounceTimer = null;
    this.pollTimer = null;
    this.busy = false;
    this.started = false;
    this.rev = 0;                    // 前端据此判断是否需要刷新视频库
    this.lastCheckAt = 0;
    this.lastAddedAt = 0;
    this.lastAdded = 0;
    this.totalAdded = 0;
    this.lastError = '';
    this.lastReason = '';            // 最近一次扫描是谁触发的：startup / watch / poll / manual
    this.lastScanMs = 0;
    // 启动扫描单独记一份：之后每 10 秒的轮询会把 lastReason 覆盖成 poll，
    // 前端就再也看不到「刚启动时扫了什么」，所以另存一份不被覆盖的
    this.lastStartupAt = 0;
    this.lastStartupAdded = 0;
    this.onChange = null;
  }

  settings() {
    const s = this.store.config ? this.store.config.settings : {};
    return {
      enabled: s.autoScan !== false,
      intervalSec: Math.max(3, Math.min(300, Number(s.autoScanInterval) || DEFAULT_SETTINGS.autoScanInterval)),
    };
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.sync();
    this.resetPoll();
    // 每次打开程序都完整扫一遍：补上程序没开着时新增、改名、挪走的文件。
    // force 让它不受「自动扫描」开关限制 —— 那个开关控制的是后台轮询，
    // 而「开机扫一次」是用户明确要的行为，关着自动扫描也该扫。
    setTimeout(() => this.check('startup', { force: true }), 1200).unref();
  }

  /** 设置或文件夹发生变化时重建监听 */
  refresh() {
    this.sync();
    this.resetPoll();
  }

  resetPoll() {
    if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = null; }
    const { enabled, intervalSec } = this.settings();
    if (!enabled || !this.started) return;
    this.pollTimer = setInterval(() => { this.check('poll'); }, intervalSec * 1000);
    if (this.pollTimer.unref) this.pollTimer.unref();
  }

  sync() {
    const { enabled } = this.settings();
    const folders = enabled && this.store.config ? this.store.config.folders : [];
    const byId = new Map(folders.map((f) => [f.id, f]));
    for (const [id, entry] of [...this.watchers]) {
      const f = byId.get(id);
      if (!f || f.path !== entry.path) {
        try { entry.watcher.close(); } catch (_) {}
        this.watchers.delete(id);
      }
    }
    for (const f of folders) {
      if (this.watchers.has(f.id)) continue;
      try {
        const w = fs.watch(f.path, { recursive: true, persistent: false }, () => this.schedule());
        w.on('error', (e) => {
          this.lastError = `「${f.name}」监听中断：${e.message}（继续使用定时轮询）`;
          try { w.close(); } catch (_) {}
          this.watchers.delete(f.id);
        });
        this.watchers.set(f.id, { path: f.path, watcher: w });
      } catch (e) {
        // 部分网络盘 / 旧系统不支持 recursive，交给定时轮询
        this.lastError = `「${f.name}」无法实时监听（${e.code || e.message}），已改用定时轮询`;
      }
    }
  }

  schedule() {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => this.check('watch'), DEBOUNCE_MS);
    if (this.debounceTimer.unref) this.debounceTimer.unref();
  }

  async check(reason, opts = {}) {
    if (this.busy) {
      // 启动扫描撞上正在跑的轮询时不能就这么算了，等它结束再来一次
      if (opts.force) setTimeout(() => this.check(reason, opts), 3000).unref();
      return null;
    }
    const { enabled } = this.settings();
    if (!this.store.config) return null;
    // force：不管「自动扫描」开关，照扫一次（程序启动时用）
    if (!enabled && !opts.force) return null;
    this.busy = true;
    const t0 = Date.now();
    let added = 0;
    let changed = 0;
    try {
      for (const folder of this.store.config.folders) {
        try {
          const st = await fs.promises.stat(folder.path).catch(() => null);
          if (!st || !st.isDirectory()) { folder.exists = false; continue; }
          const r = await scanner.scanFolder(this.store, folder, { reviveHidden: false, quiet: true });
          added += r.added || 0;
          changed += (r.added || 0) + (r.missing || 0);
        } catch (e) {
          this.lastError = `${folder.name}: ${e.message}`;
        }
      }
      this.lastCheckAt = Date.now();
      this.lastReason = reason;
      this.lastScanMs = this.lastCheckAt - t0;
      if (added) {
        this.lastAddedAt = this.lastCheckAt;
        this.lastAdded = added;
        this.totalAdded += added;
      }
      // 启动扫描每次都留一行日志：用户问「到底扫没扫」时能直接查
      if (reason === 'startup') {
        this.lastStartupAt = this.lastCheckAt;
        this.lastStartupAdded = added;
        diag(`[扫描] 启动扫描完成：${this.store.config.folders.length} 个文件夹，新增 ${added}，变化 ${changed}，用时 ${this.lastScanMs}ms`);
      } else if (added || changed) {
        diag(`[扫描] ${reason}：新增 ${added}，变化 ${changed}，用时 ${this.lastScanMs}ms`);
      }
      if (changed) {
        this.rev += 1;
        if (this.onChange) this.onChange({ added, rev: this.rev, reason });
      }
      this.sync();
      return { added, changed };
    } finally {
      this.busy = false;
    }
  }

  status() {
    const { enabled, intervalSec } = this.settings();
    const folders = this.store.config ? this.store.config.folders : [];
    return {
      enabled, intervalSec, rev: this.rev,
      folders: folders.length,
      watching: this.watchers.size,
      watchPaths: [...this.watchers.values()].map((w) => path.basename(w.path) || w.path),
      lastCheckAt: this.lastCheckAt,
      lastAddedAt: this.lastAddedAt,
      lastAdded: this.lastAdded,
      totalAdded: this.totalAdded,
      lastReason: this.lastReason,
      lastScanMs: this.lastScanMs,
      lastStartupAt: this.lastStartupAt,
      lastStartupAdded: this.lastStartupAdded,
      lastError: this.lastError,
    };
  }

  stop() {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    if (this.pollTimer) clearInterval(this.pollTimer);
    for (const { watcher } of this.watchers.values()) {
      try { watcher.close(); } catch (_) {}
    }
    this.watchers.clear();
    this.started = false;
  }
}

module.exports = { Watcher };
