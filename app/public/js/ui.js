/* ui.js — 弹窗 / 右键菜单 / 选择器 / 提示 */
window.UI = (function () {
  const { esc, icon } = Util;

  /* ---------- Toast ---------- */
  function toast(message, type, ms) {
    const root = document.getElementById('toasts');
    const el = document.createElement('div');
    el.className = 'toast' + (type ? ' ' + type : '');
    const ic = type === 'error' ? icon('info') : type === 'ok' ? icon('check') : icon('info');
    el.innerHTML = `<span class="ic">${ic}</span><span>${esc(message)}</span>`;
    root.appendChild(el);
    setTimeout(() => {
      el.style.transition = 'opacity .25s, transform .25s';
      el.style.opacity = '0';
      el.style.transform = 'translateY(6px)';
      setTimeout(() => el.remove(), 260);
    }, ms || (type === 'error' ? 4200 : 2400));
  }

  /* ---------- Modal ---------- */
  function modal(opts) {
    const root = document.getElementById('modal-root');
    const overlay = document.createElement('div');
    overlay.className = 'overlay';
    const actions = opts.actions || [];
    overlay.innerHTML = `
      <div class="modal${opts.wide ? ' wide' : ''}" style="${opts.width ? `width:min(${opts.width}px,100%)` : ''}">
        <div class="modal-head">
          <h3>${esc(opts.title || '')}</h3>
          <button class="btn icon sm ghost" data-close>${icon('x')}</button>
        </div>
        <div class="modal-body">${opts.body || ''}</div>
        ${actions.length ? `<div class="modal-foot">${actions.map((a, i) => `<button class="btn ${a.kind === 'primary' ? 'primary' : a.kind === 'danger' ? 'danger' : ''}" data-act="${i}">${a.icon ? icon(a.icon) : ''}${esc(a.label)}</button>`).join('')}</div>` : ''}
      </div>`;
    root.appendChild(overlay);

    let closed = false;
    function close(value) {
      if (closed) return;
      closed = true;
      overlay.style.transition = 'opacity .14s';
      overlay.style.opacity = '0';
      setTimeout(() => overlay.remove(), 140);
      document.removeEventListener('keydown', onKey);
      if (opts.onClose) opts.onClose(value);
    }
    function onKey(e) {
      if (e.key === 'Escape') { e.stopPropagation(); close(null); }
    }
    document.addEventListener('keydown', onKey);
    overlay.addEventListener('mousedown', (e) => { if (e.target === overlay && opts.dismissable !== false) close(null); });
    overlay.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => close(null)));
    overlay.querySelectorAll('[data-act]').forEach((b) => {
      b.addEventListener('click', async () => {
        const action = actions[Number(b.dataset.act)];
        if (!action) return;
        if (action.onClick) {
          const keep = await action.onClick(close, overlay);
          if (keep === false) return;
        }
        if (action.close !== false) close(action.value === undefined ? true : action.value);
      });
    });
    const api = { overlay, close, body: overlay.querySelector('.modal-body'), root: overlay.querySelector('.modal') };
    if (opts.onMount) opts.onMount(api);
    return api;
  }

  function confirm(title, message, confirmLabel, danger) {
    return new Promise((resolve) => {
      let done = false;
      const m = modal({
        title,
        body: `<p style="margin:0;font-size:13px;line-height:1.75;color:var(--text-dim)">${message}</p>`,
        actions: [
          { label: '取消', onClick: () => { done = true; resolve(false); } },
          { label: confirmLabel || '确定', kind: danger ? 'danger' : 'primary', onClick: () => { done = true; resolve(true); } },
        ],
        onClose: () => { if (!done) resolve(false); },
      });
      return m;
    });
  }

  function prompt(title, value, label, placeholder) {
    return new Promise((resolve) => {
      let done = false;
      modal({
        title,
        body: `<div class="field"><label>${esc(label || '')}</label>
          <input class="input" id="prompt-input" value="${esc(value || '')}" placeholder="${esc(placeholder || '')}" />
        </div>`,
        actions: [
          { label: '取消', onClick: () => { done = true; resolve(null); } },
          {
            label: '保存', kind: 'primary',
            onClick: (close, ov) => {
              done = true;
              resolve(ov.querySelector('#prompt-input').value.trim());
            },
          },
        ],
        onMount: (m) => {
          const input = m.overlay.querySelector('#prompt-input');
          input.focus();
          input.select();
          input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
              done = true;
              resolve(input.value.trim());
              m.close();
            }
          });
        },
        onClose: () => { if (!done) resolve(null); },
      });
    });
  }

  /* ---------- 右键菜单 ---------- */
  let ctxCleanup = [];

  function contextMenu(x, y, items, nested) {
    const root = document.getElementById('ctx-root');
    if (!nested) closeContext();
    else root.querySelectorAll('.ctx.sub').forEach((n) => n.remove());
    const menu = document.createElement('div');
    menu.className = 'ctx' + (nested ? ' sub' : '');
    menu.innerHTML = items.map((it, i) => {
      if (it.sep) return '<div class="sep"></div>';
      if (it.head) return `<div class="head">${esc(it.head)}</div>`;
      const self = `<button data-i="${i}" class="${it.danger ? 'danger' : ''}${it.children ? ' has-sub' : ''}"${it.disabled ? ' disabled' : ''}>${it.icon ? icon(it.icon) : '<span style="width:14px"></span>'}<span>${esc(it.label)}</span>${it.children ? '<i class="chev">›</i>' : ''}</button>`;
      if (!it.children) return self;
      // 子菜单直接展开在当前菜单内部（点击父项切换），不依赖悬停飞出，点击不会被误关
      const kids = it.children.map((c, k) => (c.sep
        ? '<div class="sep"></div>'
        : `<button data-i="${i}" data-ci="${k}" class="subitem${c.disabled ? ' is-disabled' : ''}"${c.disabled ? ' disabled' : ''}>${c.icon ? icon(c.icon) : '<span style="width:14px"></span>'}<span>${esc(c.label)}</span></button>`)).join('');
      return self + `<div class="ctx-inline" hidden>${kids}</div>`;
    }).join('');
    root.appendChild(menu);
    const fit = () => {
      const rect = menu.getBoundingClientRect();
      const left = Math.min(x, window.innerWidth - rect.width - 8);
      const top = Math.min(y, window.innerHeight - rect.height - 8);
      menu.style.left = Math.max(8, left) + 'px';
      menu.style.top = Math.max(8, top) + 'px';
      menu.style.maxHeight = (window.innerHeight - 16) + 'px';
    };
    fit();
    menu.querySelectorAll('button[data-i]').forEach((b) => {
      const it = items[Number(b.dataset.i)];
      if (b.dataset.ci !== undefined) {
        const child = it && it.children ? it.children[Number(b.dataset.ci)] : null;
        b.addEventListener('click', async (e) => {
          e.stopPropagation();
          closeContext();
          if (child && child.onClick) await child.onClick();
        });
        return;
      }
      if (it && it.children) {
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          const box = b.nextElementSibling;
          const willOpen = box.hasAttribute('hidden');
          // 手风琴：只展开一个
          menu.querySelectorAll('.ctx-inline').forEach((x) => x.setAttribute('hidden', ''));
          menu.querySelectorAll('button.has-sub').forEach((x) => x.classList.remove('open'));
          if (willOpen) { box.removeAttribute('hidden'); b.classList.add('open'); }
          fit();
        });
        return;
      }
      b.addEventListener('click', async () => {
        closeContext();
        if (it && it.onClick) await it.onClick();
      });
    });
    const onDocDown = (e) => { if (!root.contains(e.target)) closeContext(); };
    const onScroll = () => closeContext();
    const tid = setTimeout(() => {
      document.addEventListener('mousedown', onDocDown);
      document.addEventListener('contextmenu', onDocDown);
      window.addEventListener('scroll', onScroll, true);
      window.addEventListener('resize', onScroll);
      ctxCleanup.push(() => {
        document.removeEventListener('mousedown', onDocDown);
        document.removeEventListener('contextmenu', onDocDown);
        window.removeEventListener('scroll', onScroll, true);
        window.removeEventListener('resize', onScroll);
      });
    }, 0);
    ctxCleanup.push(() => clearTimeout(tid));
    return menu;
  }

  function openSub(btn, children) {
    if (!children || !children.length) return;
    const r = btn.getBoundingClientRect();
    const wide = 210;
    let x = r.right - 2;
    if (x + wide > window.innerWidth - 8) x = Math.max(8, r.left - wide + 2);
    contextMenu(x, r.top - 5, children, true);
  }

  function closeContext() {
    const root = document.getElementById('ctx-root');
    if (root) root.innerHTML = '';
    ctxCleanup.forEach((fn) => { try { fn(); } catch (e) {} });
    ctxCleanup = [];
  }

  /* ---------- 文件夹浏览 ---------- */
  function folderPicker(opts) {
    opts = opts || {};
    return new Promise((resolve) => {
      let current = opts.initial || '';
      let done = false;
      const m = modal({
        title: opts.title || '选择文件夹',
        body: `<div class="field">
            <div class="crumbs" id="fp-crumbs"></div>
            <div class="browse-list" id="fp-list"><div class="empty" style="padding:26px"><div class="spin"></div></div></div>
            <div class="hint">单击文件夹进入下一级；也可以直接粘贴路径后确认。</div>
            <input class="input" id="fp-path" value="${esc(current)}" placeholder="C:\\Videos" />
          </div>`,
        actions: [
          { label: '取消', onClick: () => { done = true; resolve(null); } },
          {
            label: opts.confirmLabel || '选择此文件夹', kind: 'primary',
            onClick: (close, ov) => {
              done = true;
              const p = ov.querySelector('#fp-path').value.trim();
              resolve(p || current || null);
            },
          },
        ],
        onMount: (api) => {
          const list = api.overlay.querySelector('#fp-list');
          const crumbs = api.overlay.querySelector('#fp-crumbs');
          const input = api.overlay.querySelector('#fp-path');
          async function load(p) {
            list.innerHTML = '<div class="empty" style="padding:26px"><div class="spin"></div></div>';
            try {
              const data = await API.listDir(p);
              current = data.path || '';
              input.value = current;
              const parts = current ? current.split('\\').filter(Boolean) : [];
              crumbs.innerHTML = `<button data-p="">此电脑</button>` + parts.map((seg, i) => {
                const target = parts.slice(0, i + 1).join('\\') + '\\';
                return `${icon('arrowRight', 12)}<button data-p="${esc(target)}">${esc(seg)}</button>`;
              }).join('');
              crumbs.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => load(b.dataset.p)));
              list.innerHTML = data.dirs.length
                ? data.dirs.map((d) => `<button class="browse-item" data-p="${esc(d.path)}">${icon('folder')}<span>${esc(d.name)}</span></button>`).join('')
                : '<div class="empty" style="padding:20px">没有子文件夹</div>';
              list.querySelectorAll('[data-p]').forEach((b) => b.addEventListener('click', () => load(b.dataset.p)));
            } catch (e) {
              list.innerHTML = `<div class="empty" style="padding:20px">${esc(e.message)}</div>`;
            }
          }
          load(current);
        },
        onClose: () => { if (!done) resolve(null); },
      });
    });
  }

  /* ---------- 标签选择 ---------- */
  async function tagPicker(opts) {
    opts = opts || {};
    const all = St.userTags();   // 「发射 N 次」自动标签不进手动标签选择器
    const selected = new Set(opts.selectedIds || []);
    return new Promise((resolve) => {
      let done = false;
      const body = `
        <div class="field">
          <label>勾选要给这些视频打上的标签</label>
          <div class="browse-list" id="tp-list" style="max-height:300px">
            ${all.length ? all.map((t) => `
              <label class="browse-item" style="cursor:pointer">
                <input type="checkbox" data-tag="${t.id}" ${selected.has(t.id) ? 'checked' : ''} style="accent-color:var(--accent);width:15px;height:15px" />
                <span class="tag-swatch" style="background:${esc(t.color || Util.colorFor(t.name))}"></span>
                <span>${esc(t.name)}</span>
              </label>`).join('') : '<div class="empty" style="padding:18px;font-size:12px">还没有标签，先在下面新建一个</div>'}
          </div>
        </div>
        <div class="row">
          <input class="input grow" id="tp-new" placeholder="新建标签，回车添加" />
          <button class="btn" id="tp-add">${icon('plus')}新建</button>
        </div>`;
      modal({
        title: opts.title || '编辑标签',
        body,
        actions: [
          { label: '取消', onClick: () => { done = true; resolve(null); } },
          {
            label: '应用', kind: 'primary',
            onClick: (close, ov) => {
              const ids = [...ov.querySelectorAll('[data-tag]:checked')].map((i) => i.dataset.tag);
              done = true;
              resolve(ids);
            },
          },
        ],
        onMount: (api) => {
          const add = async () => {
            const input = api.overlay.querySelector('#tp-new');
            const name = input.value.trim();
            if (!name) return;
            try {
              const { tag } = await API.createTag(name, Util.colorFor(name));
              St.addTag(tag);
              selected.add(tag.id);
              input.value = '';
              const list = api.overlay.querySelector('#tp-list');
              if (list.querySelector('.empty')) list.innerHTML = '';
              const row = document.createElement('label');
              row.className = 'browse-item';
              row.style.cursor = 'pointer';
              row.innerHTML = `<input type="checkbox" data-tag="${tag.id}" checked style="accent-color:var(--accent);width:15px;height:15px" />
                <span class="tag-swatch" style="background:${esc(tag.color || Util.colorFor(tag.name))}"></span><span>${esc(tag.name)}</span>`;
              list.appendChild(row);
            } catch (e) { toast(e.message, 'error'); }
          };
          api.overlay.querySelector('#tp-add').addEventListener('click', add);
          api.overlay.querySelector('#tp-new').addEventListener('keydown', (e) => {
            if (e.key === 'Enter') { e.preventDefault(); add(); }
          });
        },
        onClose: () => { if (!done) resolve(null); },
      });
    });
  }

  /* ---------- 刮削对话框 ---------- */
  async function scrapeDialog(videoId, presetQuery) {
    const video = St.videos.find((v) => v.id === videoId);
    if (!video) return;
    const guess = Util.baseName(video.fileName);
    const code = Util.guessCode(video.fileName);
    let currentQuery = presetQuery || (St.metaStore[videoId] && St.metaStore[videoId].query) || code || guess;
    const noSource = !(St.sources || []).some((s) => s.enabled);
    const hadMeta = !!St.metaOf(videoId);
    let stopCfWatchOuter = () => {};
    const api = modal({
      title: hadMeta ? '重新刮削影视信息' : '刮削影视信息',
      wide: true,
      body: `<div class="field">
          <label>检索关键词${code ? `（已从文件名识别到番号 <b style="color:var(--accent)">${esc(code)}</b>）` : ''}</label>
          <div class="row">
            <input class="input grow" id="sc-q" value="${esc(currentQuery)}" placeholder="番号或片名，例如 XRLE-028" />
            <button class="btn primary" id="sc-go">${icon('search')}${hadMeta ? '重新刮削' : '开始刮削'}</button>
          </div>
          <div class="hint">仅在你点击刮削时联网，其余时间完全离线。启用的源会同时查询，顺序用于同分时决定优先级。</div>
          ${hadMeta ? `<div class="hint" style="margin-top:4px;color:var(--accent)">这个视频已经刮削过：批量刮削会自动跳过它，在这里手动刮削并应用候选后会覆盖现有信息（标签不受影响）。</div>` : ''}
        </div>
        <div class="panel" id="sc-nosrc" style="margin-bottom:12px;${noSource ? '' : 'display:none'}">
          <h4>${icon('sparkles')}先添加一个刮削源（填个网址就行）</h4>
          <div class="row">
            <input class="input grow" id="sc-dlg-url" placeholder="例如 javdb.com，或站点的搜索结果页地址" />
            <button class="btn" id="sc-dlg-add">${icon('sparkles')}自动识别并添加</button>
          </div>
          <div class="hint" id="sc-dlg-hint" style="margin-top:6px">会自动找站内搜索、识别列表与海报，成功后立即开始刮削。</div>
        </div>
        <div id="sc-result"><div class="empty" style="padding:28px"><div style="font-size:12.5px">输入片名后开始刮削</div></div></div>`,
      actions: [{ label: '关闭', onClick: () => {} }],
      onClose: () => stopCfWatchOuter(),
      onMount: (m) => {
        const input = m.overlay.querySelector('#sc-q');
        const result = m.overlay.querySelector('#sc-result');
        const go = m.overlay.querySelector('#sc-go');
        input.focus();
        input.select();

        /* 没有刮削源时，就地填网址自动添加 */
        const addBtn = m.overlay.querySelector('#sc-dlg-add');
        if (addBtn) {
          const urlInput = m.overlay.querySelector('#sc-dlg-url');
          const hint = m.overlay.querySelector('#sc-dlg-hint');
          const add = async () => {
            const u = urlInput.value.trim();
            if (!u) { urlInput.focus(); return; }
            addBtn.disabled = true;
            hint.textContent = '正在识别这个站点…';
            try {
              const res = await API.autoSource(u, input.value.trim(), true);
              await St.reload();
              hint.textContent = `已添加「${res.source.name}」，正在刮削…`;
              m.overlay.querySelector('#sc-nosrc').style.display = 'none';
              toast('已添加刮削源', 'ok');
              run();
            } catch (e) {
              hint.textContent = e.message;
              addBtn.disabled = false;
            }
          };
          addBtn.addEventListener('click', add);
          urlInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') add(); });
        }

        let cfTimer = null;
        const stopCfWatch = () => { if (cfTimer) { clearInterval(cfTimer); cfTimer = null; } };
        stopCfWatchOuter = () => { stopCfWatch(); stopRunTimer(); };

        /**
         * 刮削失败时的「可操作」面板。
         * 关键变化：以前只把错误文本贴出来，用户看到「人机验证还没过」却不知道去哪点；
         * 现在明确告诉他是哪个站点、窗口弹没弹出来，并给出按钮。
         */
        function renderFail(err, extra) {
          const d = (err && err.data) || {};
          const cf = (extra && extra.cf) || d.cf || null;
          const cfList = (extra && extra.cfList) || d.cfList || [];
          const usable = (extra && extra.disabledUsable) || d.disabledUsable || null;
          const site = (cf && cf.name) || (cfList[0] && cfList[0].name) || '';
          const msg = (err && err.message) || '刮削失败';

          const cfBtn = (cf || cfList.length)
            ? `<button class="btn" id="sc-cf">${icon('info')}${cf && cf.opened ? '重新打开验证窗口' : '打开验证窗口'}</button>`
            : '';
          const useBtn = usable
            ? `<button class="btn primary" id="sc-use">${icon('sparkles')}启用「${esc(usable.name)}」并重刮</button>`
            : '';

          let why = '';
          if (cf && cf.opened) {
            why = `<div class="hint" style="margin-top:6px;color:var(--accent)">已自动弹出 ${esc(site || '站点')} 的页面：若是「确认您是人类」就点一下，验证完成会自动重新刮削；若看到 <b>Attention Required</b>，说明当前代理节点被 Cloudflare 拦了，换个节点再试。</div>`;
          } else if (cf && cf.blocked) {
            why = `<div class="hint" style="margin-top:6px">已确认 ${esc(site || '站点')} 是被 Cloudflare 按出口 IP 直接拦掉的（不是点一下就能过的验证），换一个代理节点或开全局后再试。需要亲眼确认可以点下面按钮把页面打开。</div>`;
          } else if (cf && cf.busy) {
            why = `<div class="hint" style="margin-top:6px;color:var(--accent)">${esc(site || '站点')} 的验证窗口已经开着，先在里面完成验证，完成后会自动重新刮削。</div>`;
          } else if (cf || cfList.length) {
            why = `<div class="hint" style="margin-top:6px">${esc(site || '站点')} 需要先过一次人机验证，点下面的按钮会打开页面。</div>`;
          }

          result.innerHTML = `<div class="panel" style="border-color:color-mix(in oklab, var(--danger) 35%, transparent)">
            <h4>${icon('info')}没刮到信息</h4>
            <p style="font-size:12.5px;color:var(--text-dim);margin:6px 0 0">${esc(msg)}</p>
            ${why}
            <div class="row" style="margin-top:10px">${useBtn}${cfBtn}<button class="btn" id="sc-retry">${icon('search')}再刮一次</button></div>
          </div>`;

          const goBtn = result.querySelector('#sc-retry');
          if (goBtn) goBtn.addEventListener('click', () => run());
          const use = result.querySelector('#sc-use');
          if (use) {
            use.addEventListener('click', async () => {
              use.disabled = true;
              try {
                await API.updateSource(usable.sourceId, { enabled: true });
                await St.reload();
                toast(`已启用「${usable.name}」，正在重新刮削`, 'ok');
                run();
              } catch (e2) {
                use.disabled = false;
                toast(e2.message, 'error');
              }
            });
          }
          const cfBut = result.querySelector('#sc-cf');
          if (cfBut) {
            cfBut.addEventListener('click', async () => {
              cfBut.disabled = true;
              try {
                const payload = {
                  url: (cf && cf.url) || (cfList[0] && cfList[0].url),
                  domain: (cf && cf.domain) || (cfList[0] && cfList[0].domain),
                  sourceId: (cf && cf.sourceId) || (cfList[0] && cfList[0].sourceId),
                };
                const r = await API.cfLogin(payload);
                if (r && r.busy) toast('验证窗口已经开着了，先完成它', 'error');
                else toast('已打开验证窗口，过完验证会自动重新刮削');
                watchCf();
              } catch (e2) {
                toast(e2.message || '打不开验证窗口', 'error');
              } finally {
                cfBut.disabled = false;
              }
            });
          }
          // 只要验证窗口真的在跑，就盯着它：过完自动重刮，不用用户再点
          if ((cf && (cf.opened || cf.busy)) || (!cf && cfList.length)) watchCf();
        }

        function watchCf() {
          stopCfWatch();
          let idle = 0;
          cfTimer = setInterval(async () => {
            let state;
            try { state = await API.cfLoginState(); } catch (_) { return; }
            if (!state) return;
            if (state.busy) { idle = 0; return; }
            const done = state.result;
            if (!done) {
              idle += 1;
              // 窗口还没开或刚关掉没结果：给几轮宽限后停下，别一直空转
              if (idle > 6) stopCfWatch();
              return;
            }
            stopCfWatch();
            if (done.ok) {
              toast('验证已通过，正在重新刮削…', 'ok');
              run();
            } else {
              toast(done.blocked ? '这个节点被 Cloudflare 拦了，换个节点再试' : `没通过验证：${done.detail || done.reason || '没拿到 cf_clearance'}`, 'error', 6000);
            }
          }, 1500);
        }

        /** 刮削请求的实时秒表：以前只有一个转圈，用户不知道到底在跑还是死了 */
        let runTimer = null;
        /** 正在应用候选结果：连点只认第一下，避免多次请求互相覆盖 */
        let applying = false;
        const stopRunTimer = () => { if (runTimer) { clearInterval(runTimer); runTimer = null; } };

        async function run() {
          if (applying) return;
          const q = input.value.trim();
          if (!q) return;
          stopCfWatch();
          stopRunTimer();
          const srcCount = (St.sources || []).filter((s) => s.enabled).length;
          const t0 = Date.now();
          result.innerHTML = `<div class="empty" style="padding:26px"><div class="spin"></div>
            <div style="font-size:12px;margin-top:6px">正在查询 ${srcCount} 个刮削源… <span class="run-elapsed">已用 0 秒</span></div>
            <div style="font-size:11.5px;margin-top:4px;color:var(--text-mute)">每个源最多等 18 秒，慢的会自动跳过</div></div>`;
          runTimer = setInterval(() => {
            const el = result.querySelector('.run-elapsed');
            if (el) el.textContent = `已用 ${((Date.now() - t0) / 1000).toFixed(0)} 秒`;
          }, 400);
          go.disabled = true;
          try {
            const data = await API.scrape(videoId, { query: q });
            const errList = (data.errors || []);
            const cfList = data.cfList || [];
            const errHtml = errList.length
              ? `<div class="hint" style="margin-bottom:8px;color:var(--text-mute)">有 ${errList.length} 个源没取到结果：${errList.map(esc).join('；')}</div>`
              : '';
            if (!data.candidates.length) {
              if (cfList.length || (data.errors && data.errors.length)) {
                renderFail(new Error(errList.length ? errList.join('；') : '没有找到匹配结果'), data);
              } else {
                result.innerHTML = `<div class="empty" style="padding:24px">没有找到匹配结果</div>${errHtml}`;
              }
              return;
            }
            result.innerHTML = `<div class="hint" style="margin-bottom:8px">找到 ${data.candidates.length} 个候选（来源标在片名下方），点击应用：</div>${errHtml}
              <div class="panel-list">${data.candidates.map((c, i) => `
                <div class="cand" data-i="${i}">
                  ${c.posterUrl ? `<img src="${esc(c.posterUrl)}" loading="lazy" onerror="this.style.visibility='hidden'" />` : `<div style="width:58px;aspect-ratio:2/3;border-radius:6px;background:var(--panel-3);flex:0 0 auto"></div>`}
                  <div class="ci">
                    <b>${esc(c.title)}${c.year ? ` <span style="color:var(--text-mute);font-weight:400">(${esc(c.year)})</span>` : ''}</b>
                    <span class="src">${[c.code, c.sourceName, c.rating ? '★ ' + c.rating : '', c.score ? '匹配度 ' + (c.score * 100).toFixed(0) + '%' : ''].filter(Boolean).map(esc).join(' · ')}</span>
                    ${(c.actresses && c.actresses.length) ? `<span class="src">女优：${esc(c.actresses.join('、'))}${c.studio ? '　片商：' + esc(c.studio) : ''}</span>` : (c.studio ? `<span class="src">片商：${esc(c.studio)}</span>` : '')}
                    ${(c.genres && c.genres.length) ? `<div class="rel-tags" style="margin-top:4px">${c.genres.slice(0, 6).map((g) => `<i style="background:var(--panel-3);color:var(--text-dim)">${esc(g)}</i>`).join('')}</div>` : ''}
                    ${(c.samples && c.samples.length) ? `<span class="src" style="color:var(--accent)">含 ${c.samples.length} 张样张预览图</span>` : ''}
                    ${c.plot ? `<p>${esc(c.plot)}</p>` : ''}
                  </div>
                </div>`).join('')}</div>`;
            result.querySelectorAll('.cand').forEach((el) => {
              el.addEventListener('click', async () => {
                if (applying) return;           // 连点只认第一下
                applying = true;
                const c = data.candidates[Number(el.dataset.i)];
                // 立刻给出可见反馈：其它候选变灰不可点，被点的那条显示正在做什么。
                // 应用过程要下载海报 + 最多 20 张样张，几秒钟很正常，不能让它看起来像没反应。
                result.querySelectorAll('.cand').forEach((x) => x.classList.add('busy'));
                el.classList.remove('busy');
                el.classList.add('applying');
                el.insertAdjacentHTML('beforeend', '<span class="cand-busy">正在下载海报与样张…</span>');
                try {
                  await API.applyMeta(videoId, c, q);
                  const tip = el.querySelector('.cand-busy');
                  if (tip) tip.textContent = '正在刷新列表…';
                  await St.reload();
                  toast('已应用刮削信息', 'ok');
                  if (App.route() === 'play' && St.playerId === videoId) PlayerView.refreshMeta(videoId);
                  else if (!(window.LibraryView && LibraryView.refreshOne && LibraryView.refreshOne(videoId))) App.rerender();
                  m.close();
                } catch (e) {
                  toast(e.message, 'error');
                  result.querySelectorAll('.cand').forEach((x) => x.classList.remove('busy'));
                  el.classList.remove('applying');
                  const tip = el.querySelector('.cand-busy');
                  if (tip) tip.remove();
                  applying = false;
                }
              });
            });
          } catch (e) {
            renderFail(e);
          } finally {
            stopRunTimer();
            go.disabled = false;
          }
        }
        go.addEventListener('click', run);
        input.addEventListener('keydown', (e) => { if (e.key === 'Enter') run(); });
      },
    });
    return api;
  }

  /* ---------- 按钮忙碌态 ---------- */
  async function withBusy(btn, fn) {
    if (!btn) return fn();
    const html = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = '<span class="spin" style="width:13px;height:13px"></span>' + html;
    try { return await fn(); } finally { btn.disabled = false; btn.innerHTML = html; }
  }

  return { toast, modal, confirm, prompt, contextMenu, closeContext, folderPicker, tagPicker, scrapeDialog, withBusy };
})();
