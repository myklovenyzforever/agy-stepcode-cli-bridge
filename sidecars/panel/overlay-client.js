/** Floating capsule for the verified Antigravity main world. */
(() => {
  const GLOBAL_KEY = '__AGYStepCodeBridgeOverlay';
  const CONFIG_KEY = '__AGYStepCodeBridgeConfig';
  const CAPSULE_ID = 'agy-stepcode-bridge-capsule';
  const PORTAL_ID = 'agy-stepcode-bridge-portal';
  const SLOT_ID = 'agy-bridge-topbar-slot';
  const PEER_ID = 'agy-codex-bridge-capsule';
  const uid = () => globalThis.crypto?.randomUUID?.() || Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
  const instanceId = uid();
  const config = window[CONFIG_KEY] || {};
  const previous = window[GLOBAL_KEY];
  const cached = previous?.getState?.();
  previous?.dispose?.();
  if (!window[GLOBAL_KEY]) {
    // Older releases can leave orphaned hosts after an interrupted mount.
    document.getElementById(CAPSULE_ID)?.remove();
    document.getElementById(PORTAL_ID)?.remove();
  }
  const cfg = window[CONFIG_KEY] = { ...config, rpcQueue: [], rpcPending: new Map() };
  const windowId = cfg.windowId || cached?.windowId || uid();
  const ownerId = cfg.ownerId || instanceId;
  const phaseNames = { starting: '准备中', connecting: '连接中', starting_thread: '创建会话', resuming_thread: '恢复会话',
    running_turn: '执行中', streaming: '输出中', thinking: '思考中', running_tool: '调用工具', running_command: '运行命令',
    editing_files: '修改文件', responding: '回复中', finalizing: '收尾中', cancelling: '中止中' };

  function getCurrentConversationId() {
    const path = window.location.hash?.startsWith('#/') ? window.location.hash.slice(1).split(/[?#]/)[0] : window.location.pathname;
    const match = path.match(/^\/c\/([^/]+)\/?$/i);
    try { return match ? decodeURIComponent(match[1]) : null; } catch { return null; }
  }

  const initialState = cid => ({ windowId, conversationId: cid, draftId: cid ? null : uid(), settings: {}, activeJobs: [],
    conversationStates: {}, effectiveDefaults: {}, stepcodeAccess: {}, pendingToken: null });
  let cid = getCurrentConversationId();
  let state = cached?.windowId === windowId && cached.conversationId === cid ? cached : initialState(cid);
  let ready = !cfg.bindingName;
  let receivedAt = Date.now(), routeNumber = 0;
  let disposed = false, liveTimer, layoutFrame, dockTimer, toastTimer, failureTimer, rpcRetry;
  let accessEdit = null, visibilityEdit = null, refreshing = false, refreshError = false;
  let menuOpen = false, toastUndo = null;
  let openingSidebar = false, failedSidebarOpenFor, sidebarHint, sidebarHintTimer, sidebarFailureTimer;

  function signal(type, request) {
    if (typeof window[cfg.bindingName] !== 'function') return false;
    try { window[cfg.bindingName](JSON.stringify({ type, instanceId, request })); return true; }
    catch { return false; }
  }

  function drainRpcQueue() {
    if (disposed || !cfg.bindingName) return;
    while (cfg.rpcQueue.length && signal('rpc', cfg.rpcQueue[0])) cfg.rpcQueue.shift();
    if (cfg.rpcQueue.length && rpcRetry == null) {
      rpcRetry = setTimeout(() => { rpcRetry = null; drainRpcQueue(); }, 80);
    }
  }

  function callViaCdp(path, body) {
    return new Promise((resolve, reject) => {
      const id = uid();
      const timer = setTimeout(() => {
        cfg.rpcPending.delete(id);
        const at = cfg.rpcQueue.findIndex(r => r.id === id);
        if (at >= 0) cfg.rpcQueue.splice(at, 1);
        reject(new Error('请求已超时，请重试。'));
      }, 12_000);
      cfg.rpcPending.set(id, { resolve, reject, timer });
      const request = { id, path, method: 'POST', body, expiresAt: Date.now() + 12_000 };
      cfg.rpcQueue.push(request);
      drainRpcQueue();
    });
  }

  function deliverRpcResponses(responses) {
    if (disposed) return;
    for (const item of responses || []) {
      const pending = cfg.rpcPending.get(item.id);
      if (!pending) continue;
      cfg.rpcPending.delete(item.id);
      clearTimeout(pending.timer);
      if (item.ok) pending.resolve(item.data);
      else pending.reject(new Error(item.error || '操作失败'));
    }
  }

  function clearSidebarHint() { clearTimeout(sidebarHintTimer); sidebarHint = null; }
  function showSidebarHint(text) {
    clearSidebarHint();
    sidebarHint = { cid, text };
    sidebarHintTimer = setTimeout(() => { sidebarHint = null; renderCapsule(); }, 2800);
  }
  function clearSidebarFailure() { clearTimeout(sidebarFailureTimer); failedSidebarOpenFor = undefined; }


  async function openRightSidebar() {
    if (openingSidebar || disposed) return;
    const cid = getCurrentConversationId();
    openingSidebar = true;
    clearSidebarFailure();
    clearSidebarHint();
    renderCapsule();

    const toggleSelector = '[data-testid="toggle-aux-sidebar"]';
    const pickerSelector = '[data-testid="side-panel-new-tab-view"]';
    const newTabSelector = '[data-testid="side-panel-new-tab-button"]';
    const overviewSelector = '[data-testid="overview-panel-host"]';
    const isVisible = (el, rect = el?.getBoundingClientRect()) => rect &&
      rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0 &&
      rect.left < window.innerWidth && rect.top < window.innerHeight &&
      window.getComputedStyle(el).visibility === 'visible';
    const getVisible = (selector) => Array.from(document.querySelectorAll(selector)).find((el) => isVisible(el));

    const bridgeVisible = () => {
      const toggle = document.querySelector(toggleSelector);
      if (toggle && toggle.getAttribute('aria-expanded') !== 'true') return false;
      return Array.from(document.querySelectorAll('iframe[src*="agy-stepcode-bridge"], iframe[src*="agy-stepcode-cli-bridge"]')).some((frame) => {
        const slot = frame.closest('[data-testid="sidecar-iframe-slot"]');
        return slot && window.getComputedStyle(slot).display !== 'none' && isVisible(slot) && isVisible(frame) && frame.getBoundingClientRect().width > 120;
      });
    };

    const findBridgeTab = () => {
      const sash = document.querySelector('[data-testid="side-panel-sash"]');
      const sidebar = sash?.parentElement;
      const sidebarLeft = sash?.getBoundingClientRect().right ?? document.querySelector(overviewSelector)?.getBoundingClientRect().right;
      return Array.from(document.querySelectorAll('button, [role="tab"], [role="button"]')).find((tab) => {
        if (tab.title !== 'StepCode Bridge' && tab.getAttribute('aria-label') !== 'StepCode Bridge' && tab.textContent.trim() !== 'StepCode Bridge') return false;
        if (tab.closest(overviewSelector)) return false;
        const rect = tab.getBoundingClientRect();
        return rect.top >= 25 && rect.top <= 80 && isVisible(tab, rect) &&
          (sidebar?.contains(tab) || (sidebarLeft != null && rect.left >= sidebarLeft));
      });
    };

    const findBridgeMenuItem = () => Array.from(document.querySelectorAll('[role="menu"] [role="menuitem"][data-testid="plugins-submenu-item"]'))
      .find((item) => item.textContent.trim() === 'StepCode Bridge' && isVisible(item));

    const waitFor = async (check) => {
      for (let attempt = 0; attempt < 9 && !disposed; attempt++) {
        const result = check();
        if (result) return result;
        await new Promise((resolve) => setTimeout(resolve, 125));
      }
      return null;
    };

    const click = (el, retry) => {
      if (retry) {
        const mouse = { bubbles: true, cancelable: true, composed: true, button: 0, buttons: 1 };
        el.dispatchEvent(new PointerEvent('pointerdown', { ...mouse, pointerType: 'mouse', isPrimary: true }));
        el.dispatchEvent(new MouseEvent('mousedown', mouse));
      }
      el.click();
    };

    try {
      if (bridgeVisible()) return;
      if (!cid && !document.querySelector(toggleSelector)) return;
      const toggle = await waitFor(() => document.querySelector(toggleSelector));
      if (!toggle) return;
      if (toggle.getAttribute('aria-expanded') === 'false') toggle.click();
      if (!await waitFor(() => document.querySelector(toggleSelector)?.getAttribute('aria-expanded') === 'true')) return;

      const target = await waitFor(() => bridgeVisible() || findBridgeTab() || getVisible(pickerSelector) || getVisible(newTabSelector));
      if (!target || target === true) return;
      if (!target.matches(pickerSelector)) {
        target.click();
        if (!target.matches(newTabSelector)) {
          await waitFor(bridgeVisible);
          return;
        }
      }
      if (!await waitFor(() => getVisible(pickerSelector))) return;

      for (let attempt = 0; attempt < 2 && !disposed; attempt++) {
        let item = findBridgeMenuItem();
        if (!item) {
          const extensions = await waitFor(() => getVisible(pickerSelector)?.querySelector('[data-testid="new-tab-card-extensions"]'));
          if (!extensions) return;
          click(extensions, attempt > 0);
          item = await waitFor(findBridgeMenuItem);
        }
        if (!item) continue;
        click(item, attempt > 0);
        if (await waitFor(bridgeVisible)) return;
        const tab = findBridgeTab();
        if (tab) {
          tab.click();
          await waitFor(bridgeVisible);
          return;
        }
      }
    } catch {} finally {
      if (disposed || getCurrentConversationId() !== cid) { openingSidebar = false; return; }
      let visible = false;
      try { visible = bridgeVisible(); } catch {}
      if (!visible) {
        if (!cid) {
          showSidebarHint('发消息后可开面板');
        } else {
          failedSidebarOpenFor = cid;
          if (sidebarFailureTimer !== null) clearTimeout(sidebarFailureTimer);
          sidebarFailureTimer = setTimeout(() => {
            if (failedSidebarOpenFor === cid) failedSidebarOpenFor = undefined;
            sidebarFailureTimer = null;
            if (!disposed) renderCapsule();
          }, 4000);
        }
      }
      openingSidebar = false;
      if (!disposed) renderCapsule();
    }
  }
  function detectTheme() {
    try {
      const html = document.documentElement;
      const body = document.body;
      const cls = `${html?.className || ''} ${body?.className || ''}`.toLowerCase();
      if (cls.includes('light') && !cls.includes('dark')) return 'light';
      if (cls.includes('dark') || cls.includes('vs-dark') || cls.includes('hc-black')) return 'dark';
      const bg = window.getComputedStyle(body || html).backgroundColor || '';
      const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      if (m) {
        const lum = 0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3]);
        return lum > 140 ? 'light' : 'dark';
      }
    } catch {}
    return 'dark';
  }

  const capsuleHost = document.createElement('div');
  capsuleHost.id = CAPSULE_ID;
  capsuleHost.dataset.instanceId = instanceId;
  const shadow = capsuleHost.attachShadow({ mode: 'open' });
  // Keep buttons and menu items mounted, including while the local clock ticks.
  const CSS = `
    :host { font: 12px/1.35 system-ui, "Microsoft YaHei", sans-serif; color-scheme: light dark; }
    *, *::before { box-sizing: border-box; }
    [hidden] { display: none !important; }
    #root { --ink:#ececef; --muted:#abadb6; --line:#ffffff25; --surface:#28282d; --pill:rgba(255, 255, 255, 0.05);
      --hover:#ffffff16; --cb-on-bg:#10b98128; --on:#7ce6ba; --warn:#fbd074; --err:#ffa4b3; --focus:#aab1ff;
      display:flex; max-width:100%; min-width:104px; color:var(--ink); color-scheme:dark; }
    #root.theme-light { --ink:#24252a; --muted:#5e6069; --line:#15162224; --surface:#fff; --pill:rgba(15, 23, 42, 0.035);
      --hover:#1111220e; --cb-on-bg:#05966920; --on:#047857; --warn:#965300; --err:#b01437; --focus:#545ad1; color-scheme:light; }
    button { margin:0; border:0; padding:0; font:inherit; line-height:1; color:inherit; cursor:pointer;
      background:transparent; -webkit-app-region:no-drag; }
    button:focus-visible { outline:2px solid var(--focus, currentColor); outline-offset:-2px; }
    button:disabled { cursor:wait; opacity:.65; }
    .pill-wrap { height:24px; max-width:100%; min-width:0; display:inline-flex; flex:0 0 auto; align-items:center; border:1px solid var(--line);
      border-radius:20px; overflow:hidden; background:var(--pill); white-space:nowrap; }
    .running { border-color:var(--focus); }
    .failed { border-color:var(--err); }
    .pill-wrap > button { height:100%; display:inline-flex; align-items:center; justify-content:center; }
    .pill-wrap > button:hover, .item:hover, .item:focus { background:var(--hover); }
    .pill-switch { flex:none; gap:3px; padding:0 8px; color:var(--muted); border-right:1px solid var(--line); font-size:11px; }
    .pill-switch.is-on { background:var(--cb-on-bg); color:var(--on); }
    .dot { width:7px; height:7px; border:1px solid currentColor; border-radius:50%; flex:none; }
    .is-on .dot { background:currentColor; }
    #cap-btn { gap:6px; min-width:0; padding:0 8px; font-size:11.5px; }
    .brand-icon { display:inline-flex; width:15px; height:15px; flex:none; }
    .brand-icon :is(svg,img) { display:block; width:100%; height:100%; }
    #cap-label { overflow:hidden; text-overflow:ellipsis; }
    #cap-clock { font-variant-numeric:tabular-nums; flex:none; color:var(--muted); }
    #cap-quota { color:var(--warn); font-size:11px; }
    #cap-quota.error { color:var(--err); }
    #cap-menu-button { flex:none; color:var(--muted); border-left:1px solid var(--line); padding:0 7px; }
    #root[data-density="compact"] #cap-btn { padding:0 5px; gap:4px; }
    #root[data-density="tight"] #cap-btn { padding:0 3px; gap:3px; }
    #root[data-density="tight"] #cap-switch-text { display:none; }
    #root[data-density="tight"] .pill-switch { padding:0 5px; }
    #root[data-density="tight"] #cap-menu-button { padding:0 4px; }
    #root[data-density="tight"] .running .brand-icon { display:none; }
    #cap-menu { position:fixed; inset:auto; z-index:2147483001; box-sizing:border-box; width:max-content; max-width:min(280px, calc(100vw - 16px));
      margin:0; padding:6px; border:1px solid var(--line); border-radius:10px; background:var(--surface); color:var(--ink);
      font:12px/1.45 system-ui, sans-serif; box-shadow:0 5px 18px #0003; overflow:auto; -webkit-app-region:no-drag; }
    #cap-info { margin:2px 5px 5px; padding:0 0 5px; border-bottom:1px solid var(--line); }
    #cap-info div { display:flex; justify-content:space-between; gap:12px; padding:2px 0; }
    #cap-info span:first-child { color:var(--muted); }
    #cap-info span:last-child { overflow-wrap:anywhere; }
    .item { display:block; width:100%; text-align:start; padding:7px 8px; border-radius:5px; }
    @media (prefers-reduced-motion:no-preference) { .pill-wrap, .pill-switch { transition:border-color .16s, background-color .16s; } }
  `;
  shadow.innerHTML = `<style>${CSS}</style><div id="root">
    <div class="pill-wrap" id="cap-wrap">
      <button id="cap-switch" class="pill-switch" type="button" role="switch" aria-checked="false"><span class="dot" aria-hidden="true"></span><span id="cap-switch-text"></span></button>
      <button id="cap-btn" type="button" aria-label="打开 StepCode Bridge 侧栏"><span class="brand-icon" aria-hidden="true">${cfg.brandSvg || ''}</span><span id="cap-label"></span><span id="cap-clock" hidden></span><span id="cap-quota" hidden></span></button>
      <button id="cap-menu-button" type="button" aria-haspopup="menu" aria-expanded="false" aria-controls="cap-actions" aria-label="StepCode 菜单">▾</button>
    </div>
    <div id="cap-menu" popover="manual" hidden>
      <div id="cap-info"><div><span>模型</span><span id="menu-model"></span></div><div><span>思考档位</span><span id="menu-effort"></span></div>
        <div><span>额度</span><span id="menu-quota"></span></div><div id="draft-row"><span>草稿</span><span id="menu-draft"></span></div>
        <div id="other-row"><span>其他窗口运行中</span><span id="menu-other"></span></div></div>
      <div id="cap-actions" role="menu" aria-label="StepCode 操作"><button id="cap-refresh" class="item" type="button" role="menuitem" tabindex="-1">刷新额度</button>
        <button id="cap-hide" class="item" type="button" role="menuitem" tabindex="-1">隐藏胶囊</button></div>
    </div></div>`;
  if (!cfg.brandSvg) {
    const logo = document.createElement('img');
    logo.alt = '';
    const source = document.currentScript?.src;
    logo.src = source && new URL(source).pathname.endsWith('/sidecars/panel/overlay-client.js')
      ? new URL('../../assets/logo.svg', source).href : '/logo.svg';
    shadow.querySelector('.brand-icon').appendChild(logo);
  }
  const el = id => shadow.getElementById(id);
  const root = el('root'), trigger = el('cap-menu-button'), menu = el('cap-menu');
  const items = [el('cap-refresh'), el('cap-hide')];

  const portal = document.createElement('div');
  portal.id = PORTAL_ID;
  portal.dataset.instanceId = instanceId;
  const toast = portal.attachShadow({ mode: 'open' });
  toast.innerHTML = `<style>:host{position:fixed;z-index:2147483002;right:8px;bottom:12px;max-width:calc(100vw - 16px);-webkit-app-region:no-drag}
    .toast{display:flex;align-items:center;gap:10px;padding:9px 12px;border-radius:8px;background:#292a30;color:#fff;box-shadow:0 2px 12px #0004;font:12px/1.5 system-ui,sans-serif}
    button{border:0;background:transparent;color:#c3ccff;padding:3px;cursor:pointer;font:inherit}button:focus-visible{outline:2px solid currentColor}</style>
    <div class="toast"><span id="message" role="status" aria-live="polite"></span><button type="button" id="undo">撤销</button></div>`;
  const undoButton = toast.getElementById('undo');
  function clearToast() { clearTimeout(toastTimer); toastUndo = null; portal.remove(); }
  function expireToast() {
    clearTimeout(toastTimer);
    if (toast.activeElement !== undoButton) toastTimer = setTimeout(clearToast, 9000);
  }
  function showToast(message, undo) {
    clearToast();
    toastUndo = undo || null;
    document.body.appendChild(portal);
    toast.getElementById('message').textContent = message;
    undoButton.hidden = !undo;
    undoButton.disabled = false;
    if (undo) undoButton.focus();
    expireToast();
  }

  function positionMenu() {
    if (!menuOpen) return;
    const anchor = trigger.getBoundingClientRect(), box = menu.getBoundingClientRect();
    const x = Math.max(8, Math.min(anchor.right - box.width, window.innerWidth - box.width - 8));
    const below = anchor.bottom + 4;
    menu.style.left = x + 'px';
    menu.style.maxHeight = Math.max(0, window.innerHeight - 16) + 'px';
    menu.style.top = Math.max(8, below + box.height <= window.innerHeight - 8 ? below : anchor.top - box.height - 4) + 'px';
  }
  function closeMenu(focus = false) {
    if (!menuOpen) return;
    menuOpen = false;
    if (menu.hidePopover && menu.matches(':popover-open')) menu.hidePopover();
    menu.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    if (focus && capsuleHost.isConnected) trigger.focus();
  }
  function openMenu(last = false) {
    if (!ready) return;
    if (!menuOpen) {
      menuOpen = true;
      menu.hidden = false;
      menu.showPopover?.();
      trigger.setAttribute('aria-expanded', 'true');
      positionMenu();
    }
    const enabled = items.filter(item => !item.disabled);
    enabled[last ? enabled.length - 1 : 0]?.focus();
  }
  function menuKeys(event) {
    const key = event.key;
    if (key === 'Escape') { closeMenu(true); }
    else if (key === 'Tab') { closeMenu(true); return; }
    else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(key)) {
      const enabled = items.filter(item => !item.disabled), i = enabled.indexOf(shadow.activeElement);
      const at = key === 'Home' ? 0 : key === 'End' ? enabled.length - 1 : (i + (key === 'ArrowDown' ? 1 : -1) + enabled.length) % enabled.length;
      enabled[at]?.focus();
    } else return;
    event.preventDefault();
    event.stopPropagation();
  }
  function outside(event) {
    const path = event.composedPath();
    if (menuOpen && !path.includes(trigger) && !path.includes(menu)) closeMenu();
  }

  function findComposerToolbar() {
    try {
      const editors = document.querySelectorAll('textarea, [contenteditable="true"], [role="textbox"]');
      for (const ed of editors) {
        const er = ed.getBoundingClientRect?.();
        if (!er || er.width < 120 || er.height < 12) continue;
        let cur = ed.parentElement;
        for (let i = 0; i < 8 && cur && cur !== document.body; i++) {
          const btns = cur.querySelectorAll('button, [role="button"]');
          if (btns.length >= 2) {
            for (const b of btns) {
              const txt = (b.textContent || '').trim();
              if (/^(Auto|自动|Plan|规划)/i.test(txt)) {
                return { container: b.parentElement, refNode: b };
              }
            }
          }
          cur = cur.parentElement;
        }
      }
    } catch {}
    return null;
  }

  const px = n => Number.parseFloat(n) || 0;
  const style = node => window.getComputedStyle(node);
  const hostStyle = capsuleHost.style;
  const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(scheduleLayout) : null;
  const observed = new Set();
  let slot = null;
  function observe(nodes) {
    if (!resize) return;
    for (const node of observed) if (!nodes.has(node)) { resize.unobserve(node); observed.delete(node); }
    for (const node of nodes) if (!observed.has(node)) { resize.observe(node); observed.add(node); }
  }
  function removeEmptySlot() {
    if (slot && !slot.childElementCount) { slot.remove(); slot = null; }
  }
  function before(parent, ref) {
    if (ref === capsuleHost) return;
    if (capsuleHost.parentElement !== parent || capsuleHost.nextElementSibling !== ref) parent.insertBefore(capsuleHost, ref);
  }

  function dock() {
    if (state.settings?.capsuleDockMode === 'composer') {
      const comp = findComposerToolbar();
      if (comp?.container) {
        const peer = [...comp.container.children].find(n => n.id === PEER_ID);
        before(comp.container, peer || comp.refNode);
        removeEmptySlot();
        return 'composer';
      }
    }
    const bar = document.querySelector('[data-testid="title-menu-bar"]');
    if (bar) {
      const directPeer = [...bar.children].find(n => n.id === PEER_ID);
      if (directPeer) { before(bar, directPeer); removeEmptySlot(); return 'topbar'; }
      const shared = bar.querySelector('#' + SLOT_ID) || document.getElementById(SLOT_ID) || document.createElement('div');
      if (shared !== slot) {
        slot = shared;
        slot.id = SLOT_ID;
        Object.assign(slot.style, { display:'inline-flex', alignItems:'center', alignSelf:'center', justifyContent:'flex-end',
          marginLeft:'auto', minWidth:'0', gap:'6px', height:'24px', paddingRight:'8px', webkitAppRegion:'no-drag' });
        if (!slot.style.width && !slot.style.flex) slot.style.flex = '1 1 0%';
      }
      if (slot.parentElement !== bar || slot !== bar.lastElementChild) bar.appendChild(slot);
      before(slot, [...slot.children].find(n => n.id === PEER_ID) || null);
      return 'topbar';
    }
    const title = document.querySelector('[class*="@container/titlebar"]');
    const group = title?.querySelector(':scope > div.shrink-0') || title?.lastElementChild;
    if (group && group !== title.firstElementChild) {
      const peer = [...group.children].find(n => n.id === PEER_ID);
      before(group, peer || group.querySelector(':scope > #ag-usage-monitor-capsule') || group.firstElementChild);
      removeEmptySlot();
      return 'titlebar';
    }
    if (capsuleHost.parentElement !== document.body) document.body.appendChild(capsuleHost);
    removeEmptySlot();
    return 'fixed';
  }

  // Budget each nested row from its real content box. Shrink-to-fit wrappers
  // describe their current contents, not the space available to those contents;
  // using their width as a cap makes ResizeObserver ratchet the capsule smaller.
  function slotWidth(nodes) {
    let room = Math.max(0, window.innerWidth - 16), innerUsed = 0, branch = capsuleHost, stableWidth = Infinity;
    for (let depth = 0; depth < 5; depth++) {
      const row = branch.parentElement;
      if (!row || row === document.body) break;
      nodes.add(row);
      const box = row.getBoundingClientRect(), band = branch.getBoundingClientRect(), css = style(row);
      const insets = px(css.paddingLeft) + px(css.paddingRight) + px(css.borderLeftWidth) + px(css.borderRightWidth);
      let used = insets;
      for (const other of row.children) {
        if (other === branch) continue;
        nodes.add(other);
        const r = other.getBoundingClientRect();
        if (!r.width || !r.height || r.bottom <= band.top || r.top >= band.bottom) continue;
        const os = style(other);
        used += r.width + px(os.marginLeft) + px(os.marginRight) + px(css.columnGap);
      }
      const stable = row.matches?.('[class*="@container/titlebar"], [data-testid="title-menu-bar"], header');
      const shrinkToFit = !stable && (row.classList?.contains('shrink-0') || css.display === 'inline-flex'
        || css.width === 'max-content' || css.width === 'fit-content');
      if (!shrinkToFit && box.width > 0) {
        room = Math.min(room, box.width - used - innerUsed);
        if (stable) stableWidth = box.width;
      }
      innerUsed += used;
      branch = row;
    }
    if (room < 88 && stableWidth >= 220 && window.innerWidth >= 240) room = Math.min(144, window.innerWidth - 16);
    return Math.max(112, Math.floor(room));
  }

  function layout() {
    if (disposed || !ready || hidden()) {
      closeMenu();
      capsuleHost.remove();
      removeEmptySlot();
      observe(new Set());
      return;
    }
    const mode = dock(), fixed = mode === 'fixed';
    if (capsuleHost.dataset.dock !== mode) {
      capsuleHost.dataset.dock = mode;
      Object.assign(hostStyle, { position:fixed ? 'fixed' : 'relative', top:fixed ? '4px' : '', left:'',
        height:'24px', width:'max-content', display:'inline-flex', alignSelf:'center', alignItems:'center', minWidth:'112px',
        flex:'0 0 auto', zIndex:'2147482000', webkitAppRegion:'no-drag' });
    }
    const nodes = new Set([capsuleHost]);
    const parent = capsuleHost.parentElement;
    const paired = capsuleHost.nextElementSibling?.id === PEER_ID;
    const margin = paired ? 6 - px(style(parent).columnGap) - px(style(capsuleHost.nextElementSibling).marginLeft) : 0;
    const marginCss = margin + 'px';
    if (hostStyle.marginRight !== marginCss) hostStyle.marginRight = marginCss;
    const room = Math.max(0, slotWidth(nodes) - margin);
    const density = room >= 228 ? 'wide' : room >= 144 ? 'compact' : 'tight';
    if (root.dataset.density !== density) root.dataset.density = density;
    if (hostStyle.maxWidth !== room + 'px') hostStyle.maxWidth = room + 'px';
    if (fixed) {
      const width = capsuleHost.getBoundingClientRect().width, max = window.innerWidth - width - 8;
      const peer = document.getElementById(PEER_ID);
      if (peer) nodes.add(peer);
      const peerBox = peer?.getBoundingClientRect();
      const preferred = peerBox?.width && peerBox.top < 32 ? peerBox.left - width - 6 : max;
      hostStyle.left = Math.max(8, Math.min(max, preferred)) + 'px';
    }
    observe(nodes);
    positionMenu();
  }
  function scheduleLayout() {
    if (disposed || layoutFrame != null) return;
    layoutFrame = window.requestAnimationFrame(() => { layoutFrame = null; layout(); });
  }

  function hidden() {
    if (state.settings?.enableWindowOverlay === false || state.settings?.capsuleDockMode === 'sidebar') return true;
    return visibilityEdit ?? (cid ? Boolean(state.conversationStates?.[cid]?.capsuleHidden) : Boolean(state.draftCapsuleHidden));
  }
  function scope() { return { conversationId: cid, windowId, draftId: cid ? null : state.draftId }; }
  function live(route) { return !disposed && routeNumber === route && getCurrentConversationId() === cid; }
  function acceptAck(result) {
    if (Number.isFinite(result.stateVersion) && result.stateVersion < (state.stateVersion || 0)) return false;
    if (Number.isFinite(result.stateVersion)) state.stateVersion = result.stateVersion;
    return true;
  }

  async function toggleAccess() {
    if (!ready || accessEdit !== null) return;
    const route = routeNumber;
    const enabled = cid ? !state.stepcodeAccess?.enabled : !state.pendingToken;
    const body = cid ? { ...scope(), enabled } : enabled ? { windowId, draftId: state.draftId, pendingNewConversation:true, enabled:true }
      : { windowId, draftId: state.draftId, pendingToken:state.pendingToken, cancelPending:true };
    accessEdit = enabled;
    renderCapsule();
    try {
      const result = await callViaCdp('/api/access', body);
      if (live(route) && acceptAck(result)) {
        state.stepcodeAccess = result.stepcodeAccess;
        state.pendingToken = result.pendingToken ?? null;
      }
    } catch (err) { if (live(route)) showToast(err.message); }
    finally { if (live(route)) { accessEdit = null; renderCapsule(); } }
  }

  async function refreshQuota() {
    if (refreshing || !ready) return;
    const route = routeNumber, provider = state.effectiveDefaults?.provider;
    refreshing = true;
    closeMenu(true);
    renderCapsule();
    try {
      const result = await callViaCdp('/api/refresh', scope());
      if (live(route) && provider === state.effectiveDefaults?.provider && result.quota
        && (!result.quota.provider || !provider || result.quota.provider === provider)) {
        state.quota = result.quota;
        refreshError = false;
      }
    } catch { if (live(route) && provider === state.effectiveDefaults?.provider) refreshError = true; }
    finally { if (live(route)) { refreshing = false; renderCapsule(); } }
  }

  async function visibility(body, undo = false) {
    if (!ready || visibilityEdit !== null) return;
    const route = routeNumber;
    const expected = cid ? 'conversation' : 'draft';
    closeMenu();
    visibilityEdit = !body.visible;
    undoButton.disabled = true;
    renderCapsule();
    try {
      const result = await callViaCdp('/api/capsule-visibility', body);
      if (!live(route)) return;
      if (result.appliedScope !== expected) throw new Error('隐藏范围已改变');
      if (acceptAck(result)) {
        if (cid) state.conversationStates = { [cid]: { ...state.conversationStates?.[cid], capsuleHidden:!result.visible } };
        else state.draftCapsuleHidden = !result.visible;
      }
      if (undo) clearToast();
      else showToast(cid ? '已隐藏当前对话的悬浮胶囊，其他对话不受影响' : '已隐藏当前新建页草稿胶囊，其他窗口不受影响', result.undoPayload);
    } catch (err) {
      if (live(route)) showToast(err.message, undo ? body : null);
    } finally {
      if (live(route)) {
        visibilityEdit = null;
        renderCapsule();
        if (undo && !hidden()) trigger.focus();
      }
    }
  }

  function text(id, value) {
    const node = el(id);
    if (node.textContent !== value) node.textContent = value;
  }
  function activeJob() { return cid && state.activeJobs?.find(job => job.conversationId === cid); }
  function tickClock() {
    const job = activeJob();
    if (!job) return;
    const start = typeof job.startedAt === 'number' ? job.startedAt : Date.parse(job.startedAt);
    const ms = Number.isFinite(start) ? Date.now() - start : (job.durationMs || 0) + Date.now() - receivedAt;
    const s = Math.max(0, Math.floor(ms / 1000));
    text('cap-clock', s < 60 ? s + 's' : Math.floor(s / 60) + 'm' + String(s % 60).padStart(2, '0') + 's');
  }
  function quotaStatus() {
    const q = state.quota || {}, pct = q.primary?.remainingPercent;
    const blocked = /blocked|forbidden/.test(q.quotaStatus || '');
    const failed = refreshError || q.stale || q.error || q.quotaStatus === 'error';
    const amount = q.remaining == null ? '' : [q.remaining, q.currency].filter(v => v != null).join(' ');
    const balance = q.unlimited ? '无限' : pct != null ? '余 ' + pct + '%' : amount;
    const status = blocked ? '额度受限' : failed ? '额度异常' : '';
    const missing = { unbound_key:'未绑定凭据', no_cost_endpoint:'未配置额度接口' };
    return { inline:status || (!q.unlimited && pct != null && Number(pct) <= 20 ? balance : ''), error:Boolean(status),
      full:[status, balance, amount && amount !== balance && !q.unlimited ? amount : ''].filter(Boolean).join(' · ')
        || missing[q.quotaStatus] || '待查询' };
  }
  function renderCapsule() {
    if (disposed) return;
    const job = activeJob(), active = Boolean(job);
    const pref = state.settings?.uiTheme, theme = ['dark','light'].includes(pref) ? pref : detectTheme();
    root.className = 'theme-' + theme;
    const eff = state.effectiveDefaults || {};
    const model = job?.model || eff.model || 'StepCode';
    const autoModel = !active && (eff.agentAutoModel || model === '__agent_auto__');
    const effort = !active && eff.agentAutoReasoningEffort ? '按需 ≤ ' + (eff.maxAutoReasoningEffort || 'max') : job?.reasoningEffort || eff.reasoningEffort || '默认';
    const phase = phaseNames[job?.phase] || job?.phase || '执行中';
    const armed = !cid && (accessEdit ?? Boolean(state.pendingToken));
    const on = cid ? accessEdit ?? Boolean(state.stepcodeAccess?.enabled) : armed;
    const sw = el('cap-switch');
    sw.className = 'pill-switch' + (on ? ' is-on' : '');
    sw.setAttribute('aria-checked', String(on));
    sw.setAttribute('aria-label', cid ? '当前对话的 StepCode 开关' : '预开启当前草稿的 StepCode');
    sw.title = cid ? (on ? '关闭' : '开启') + '当前对话的 StepCode' : armed ? '待首条消息生效，点击取消预开启' : '为当前草稿预开启 StepCode';
    sw.disabled = !ready || accessEdit !== null;
    text('cap-switch-text', on ? '开' : '关');
    const quota = quotaStatus();
    const failure = cid && state.recentFailures?.find(f => f.conversationId === cid);
    const failureAge = Date.now() - Date.parse(failure?.finishedAt);
    const recent = !active && failureAge >= 0 && failureAge < 30_000;
    el('cap-wrap').className = 'pill-wrap' + (active ? ' running' : recent ? ' failed' : '');
    clearTimeout(failureTimer);
    if (recent) failureTimer = setTimeout(renderCapsule, 30_001 - failureAge);
    const label = openingSidebar ? '正在打开…' : failedSidebarOpenFor === cid ? '打开失败'
      : sidebarHint?.cid === cid ? sidebarHint.text : active ? phase : autoModel ? '按需分配' : model.split('/').at(-1);
    text('cap-label', label);
    const button = el('cap-btn');
    button.title = [cid ? '打开右侧 StepCode Bridge 面板' : '发送首条消息后可打开右侧 StepCode Bridge 面板',
      '模型 ' + model, '思考档位 ' + effort, active && phase, recent && (failure.status === 'interrupted' ? '任务已中断' : '任务未完成'),
      armed && '待首条消息生效'].filter(Boolean).join('\n');
    button.setAttribute('aria-busy', String(openingSidebar));
    text('cap-quota', quota.inline);
    el('cap-quota').className = quota.error ? 'error' : '';
    el('cap-quota').hidden = !quota.inline;
    el('cap-clock').hidden = !active;
    text('menu-model', autoModel ? '按需分配' : model);
    text('menu-effort', effort);
    text('menu-quota', quota.full);
    el('draft-row').hidden = Boolean(cid);
    text('menu-draft', armed ? '待首条消息生效' : state.stepcodeAccess?.enabled ? '默认开启' : '未预开启');
    el('other-row').hidden = !state.otherWindowActiveCount;
    text('menu-other', String(state.otherWindowActiveCount || 0));
    items[0].disabled = refreshing;
    text('cap-refresh', refreshing ? '刷新中…' : '刷新额度');
    layout();
    if (active && ready && !hidden()) {
      tickClock();
      liveTimer ??= setInterval(tickClock, 500);
    } else { clearInterval(liveTimer); liveTimer = null; }
  }

  function routeChanged() {
    if (disposed || window[GLOBAL_KEY] !== self) return;
    const next = getCurrentConversationId();
    if (next === cid) return;
    routeNumber++;
    cid = next;
    clearToast();
    closeMenu();
    clearSidebarHint();
    clearSidebarFailure();
    accessEdit = visibilityEdit = null;
    refreshing = refreshError = false;
    state = { ...initialState(cid), settings:state.settings };
    ready = !cfg.bindingName;
    signal('route');
    renderCapsule();
  }
  function updateState(next) {
    if (!next || disposed) return;
    routeChanged();
    if (next.windowId != null && next.windowId !== windowId) return;
    if (Object.hasOwn(next, 'conversationId') && next.conversationId !== cid) return;
    if (Number.isFinite(next.stateVersion) && next.stateVersion < (state.stateVersion || 0)) return;
    if (next.effectiveDefaults?.provider !== state.effectiveDefaults?.provider
      || next.quota?.available && next.quota.checkedAt > (state.quota?.checkedAt || 0)) refreshError = false;
    state = { ...next, windowId, conversationId:cid, draftId:cid ? null : next.draftId || state.draftId };
    receivedAt = Date.now();
    ready = true;
    renderCapsule();
  }

  const listeners = [];
  function listen(target, type, handler, capture = false) {
    if (!target) return;
    target.addEventListener(type, handler, capture);
    listeners.push(() => target.removeEventListener(type, handler, capture));
  }
  el('cap-switch').addEventListener('click', () => void toggleAccess());
  el('cap-btn').addEventListener('click', () => void openRightSidebar());
  trigger.addEventListener('click', () => menuOpen ? closeMenu(true) : openMenu());
  trigger.addEventListener('keydown', event => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault(); event.stopPropagation(); openMenu(event.key === 'ArrowUp');
    } else if (event.key === 'Escape') closeMenu(true);
  });
  menu.addEventListener('keydown', menuKeys);
  items[0].addEventListener('click', () => void refreshQuota());
  items[1].addEventListener('click', () => void visibility({ ...scope(), scope:cid ? 'conversation' : 'draft', visible:false }));
  undoButton.addEventListener('click', () => { if (toastUndo) void visibility(toastUndo, true); });
  undoButton.addEventListener('blur', expireToast);

  const anchors = '[data-testid="title-menu-bar"], [class*="@container/titlebar"], textarea, [contenteditable="true"], [role="textbox"], #' + PEER_ID;
  function domChanged(records) {
    if (disposed || !ready || hidden()) return;
    if (!capsuleHost.isConnected || (state.settings?.capsuleDockMode === 'composer' && capsuleHost.dataset.dock !== 'composer')
      || records.some(r => observed.has(r.target) || [...r.addedNodes].some(n => n.matches?.(anchors) || n.querySelector?.(anchors)))) scheduleLayout();
  }
  const mutation = typeof MutationObserver === 'function' ? new MutationObserver(domChanged) : null;
  function dispose() {
    if (disposed) return;
    disposed = true;
    mutation?.disconnect(); resize?.disconnect();
    window.cancelAnimationFrame?.(layoutFrame);
    clearInterval(dockTimer); clearInterval(liveTimer); clearTimeout(failureTimer); clearTimeout(rpcRetry);
    clearSidebarHint(); clearSidebarFailure(); clearToast(); closeMenu();
    for (const p of cfg.rpcPending.values()) { clearTimeout(p.timer); p.reject(new Error('胶囊已卸载')); }
    cfg.rpcPending.clear(); cfg.rpcQueue.length = 0;
    capsuleHost.remove();
    if (window[GLOBAL_KEY] === self) {
      for (const remove of listeners) remove();
      removeEmptySlot();
      if (window[CONFIG_KEY] === cfg) delete window[CONFIG_KEY];
      delete window[GLOBAL_KEY];
    }
  }
  const self = { instanceId, ownerId, version:cfg.version || '2.1.0', isOpen:() => menuOpen,
    getState:() => state, updateState, deliverRpcResponses, dispose, destroy:dispose };
  window[GLOBAL_KEY] = self;
  listen(window, 'popstate', routeChanged);
  listen(window, 'hashchange', routeChanged);
  listen(window.navigation, 'currententrychange', routeChanged);
  listen(window, 'resize', scheduleLayout);
  listen(document, 'pointerdown', outside, true);
  listen(document, 'focusin', outside, true);
  listen(document, 'scroll', positionMenu, true);
  if (mutation) mutation.observe(document.body, { subtree:true, childList:true });
  else dockTimer = setInterval(() => { routeChanged(); layout(); }, 10_000);
  renderCapsule();
})();
