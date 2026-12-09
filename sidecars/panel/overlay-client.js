/**
 * @fileoverview Self-contained Floating Capsule injected into Antigravity main windows via CDP.
 */
(() => {
  const GLOBAL_KEY = '__AGYStepCodeBridgeOverlay';
  const CONFIG_KEY = '__AGYStepCodeBridgeConfig';
  const CAPSULE_ID = 'agy-stepcode-bridge-capsule';
  const PORTAL_ID = 'agy-stepcode-bridge-portal';
  const QUOTA_WARN_PERCENT = 25;
  const QUOTA_ERR_PERCENT = 10;
  const AGENT_AUTO_VALUE = '__agent_auto__';
  const phaseZhMap = {
    starting: '准备中', connecting: '启动 CLI 握手中', starting_thread: '创建会话中',
    resuming_thread: '恢复会话中', running_turn: '启动任务中', streaming: '实时输出',
    thinking: '思考推理中', running_tool: '调用工具中', running_command: '运行命令中',
    editing_files: '修改文件中', responding: '生成回复中', finalizing: '收尾统计中',
    cancelling: '正在中止',
  };

  const TOPBAR_SLOT_ID = 'agy-bridge-topbar-slot';
  const TOPBAR_SLOT_STYLE = 'margin-left:auto;display:inline-flex;align-items:center;gap:6px;padding-right:8px;height:100%;flex-shrink:0;-webkit-app-region:no-drag;';
  const DOCK_STYLE = 'display:inline-flex;align-items:center;position:relative;z-index:2147482000;flex-shrink:0;-webkit-app-region:no-drag;';
  const PANE_STYLE = DOCK_STYLE + 'margin-right:6px;';

  function removeEmptyTopbarSlot() {
    const slot = document.getElementById(TOPBAR_SLOT_ID);
    if (slot && slot.children.length === 0) slot.remove();
  }

  function setDockStyle(node, cssText) {
    if (node.getAttribute('style') !== cssText) node.setAttribute('style', cssText);
  }

  // Dispose previous hot-reloaded instance cleanly while preserving cached state
  let carryState = null;
  try {
    const prev = window[GLOBAL_KEY];
    if (prev) {
      carryState = prev.getState?.() || null;
      prev.dispose?.();
    }
  } catch {}
  try {
    document.getElementById(CAPSULE_ID)?.remove();
    removeEmptyTopbarSlot();
    document.getElementById(PORTAL_ID)?.remove();
  } catch {}

  const cfg = (window[CONFIG_KEY] = window[CONFIG_KEY] || {});
  if (!Array.isArray(cfg.rpcQueue)) cfg.rpcQueue = [];
  if (!(cfg.rpcPending instanceof Map)) cfg.rpcPending = new Map();

  let state = carryState || {
    settings: {
      capsuleDockMode: 'dual',
      defaultStepCodeEnabled: false,
      defaultModel: null,
      defaultReasoningEffort: null,
      autoMaxReasoningEffort: 'max',
    },
    conversationStates: {},
    stepcodeAccess: { enabled: false, conversationId: null },
    effectiveDefaults: { model: null, reasoningEffort: null, sandbox: 'workspace-write' },
    models: [],
    quota: null,
    activeJobs: [],
    history: [],
    recentFailures: [],
  };
  let stateReceivedAt = carryState?.snapshotAt ?? Date.now();
  let disposed = false;
  let dockTimer = null;
  let liveTickTimer = null;
  let lastRenderSig = '';
  let openingSidebar = false;
  let failedSidebarOpenFor;
  let sidebarHint = null;
  let sidebarHintTimer = null;
  let sidebarFailureTimer = null;
  let pendingNewConvAccess = null;
  let acknowledgedNewConv = null;
  let lastRenderedCid;
  let refreshingQuota = false;
  let hidingGlobalCapsule = false;
  let quotaRefreshFailure = null;
  let lastGoodQuota = null;
  let currentTheme = 'dark';
  const pendingAccess = new Map();
  const acknowledgedAccess = new Map();
  const pendingVisibility = new Map();
  const acknowledgedVisibility = new Map();

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function getCurrentConversationId() {
    let pathname;
    try { pathname = window.location.pathname; } catch {}
    if (!pathname) return null;
    const m = pathname.match(/\/c\/([^/?#]+)/i);
    try {
      return m ? decodeURIComponent(m[1]) : null;
    } catch {
      return null;
    }
  }

  function getConvSummary(cid) {
    return cid && Object.hasOwn(state.conversationStates || {}, cid) ? state.conversationStates[cid] : null;
  }

  function isAgentAuto(value) {
    return value === AGENT_AUTO_VALUE;
  }

  function quotaProviderForConversation(cid) {
    const conv = getConvSummary(cid);
    const eff = cid && state.stepcodeAccess?.conversationId === cid ? state.effectiveDefaults : null;
    const configuredModel = !isAgentAuto(state.settings?.defaultModel) ? state.settings?.defaultModel : null;
    const model = eff?.model || conv?.effectiveModel || configuredModel || state.configDefaults?.model;
    return eff?.provider || conv?.effectiveProvider
      || (model?.includes('/') ? model.split('/')[0] : state.configDefaults?.defaultProvider);
  }

  function isConversationEnabled(cid) {
    if (!cid) {
      if (pendingNewConvAccess !== null) return pendingNewConvAccess;
      if (typeof state.pendingNewConversationAccess === 'boolean') return state.pendingNewConversationAccess;
      return Boolean(state.settings?.defaultStepCodeEnabled);
    }
    const conv = getConvSummary(cid);
    if (conv) return Boolean(conv.enabled);
    if (state.stepcodeAccess?.conversationId === cid) return Boolean(state.stepcodeAccess.enabled);
    return Boolean(state.settings?.defaultStepCodeEnabled);
  }

  function displayAccess(cid, enabled) {
    state.conversationStates = { ...state.conversationStates, [cid]: { ...getConvSummary(cid), conversationId: cid, enabled } };
    if (state.stepcodeAccess?.conversationId === cid) state.stepcodeAccess = { ...state.stepcodeAccess, enabled };
  }

  function displayCapsuleHidden(cid, capsuleHidden) {
    state.conversationStates = { ...state.conversationStates, [cid]: { ...getConvSummary(cid), conversationId: cid, capsuleHidden: Boolean(capsuleHidden) } };
  }

  function isConversationCapsuleHidden(cid) {
    if (!cid) return false;
    if (pendingVisibility.has(cid)) return pendingVisibility.get(cid);
    return Boolean(getConvSummary(cid)?.capsuleHidden);
  }

  function isCapsuleHiddenNow(cid = getCurrentConversationId()) {
    return state?.settings?.enableWindowOverlay === false
      || state?.settings?.capsuleDockMode === 'sidebar'
      || isConversationCapsuleHidden(cid);
  }

  function clearSidebarHint() {
    if (sidebarHintTimer !== null) clearTimeout(sidebarHintTimer);
    sidebarHintTimer = null;
    sidebarHint = null;
  }

  function showSidebarHint(text, duration = 2800) {
    if (sidebarHintTimer !== null) clearTimeout(sidebarHintTimer);
    sidebarHint = { cid: getCurrentConversationId(), text };
    sidebarHintTimer = setTimeout(() => {
      sidebarHint = null;
      sidebarHintTimer = null;
      if (!disposed) renderCapsule();
    }, duration);
  }

  function clearSidebarFailure() {
    if (sidebarFailureTimer !== null) clearTimeout(sidebarFailureTimer);
    sidebarFailureTimer = null;
    failedSidebarOpenFor = undefined;
  }

  async function openRightSidebar() {
    if (openingSidebar) return;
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

  function shortModel(name) {
    const s = String(name || 'auto');
    return s.split('/').at(-1);
  }

  function fmtDur(ms) {
    const sec = Math.max(0, Number(ms || 0) / 1000);
    if (sec < 60) return `${sec.toFixed(1)}s`;
    const totalMin = Math.floor(sec / 60);
    if (totalMin < 60) return `${totalMin}m${Math.round(sec % 60)}s`;
    const h = Math.floor(totalMin / 60);
    return `${h}h${totalMin % 60}m`;
  }

  function fmtTokPerSec(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return '';
    return n >= 10 ? String(Math.round(n)) : n.toFixed(1);
  }

  function formatQuotaAmount(quota) {
    const value = quota?.remaining ?? quota?.primary?.remaining;
    if (value == null || !Number.isFinite(Number(value))) return '';
    const currency = quota.currency || quota.primary?.currency;
    if (!currency) return String(value);
    try {
      return new Intl.NumberFormat('zh-CN', { style: 'currency', currency, maximumFractionDigits: 4 }).format(value);
    } catch { return `${value} ${currency}`; }
  }

  function getLiveElapsedMs(job) {
    if (!job) return 0;
    if (Number.isFinite(job.durationMs)) {
      return Math.max(0, job.durationMs + Math.max(0, Date.now() - stateReceivedAt));
    }
    const started = Date.parse(job.startedAt || '');
    return Number.isFinite(started) ? Math.max(0, Date.now() - started) : 0;
  }

  function syncLiveTick() {
    if (!disposed && state.activeJobs?.length) {
      liveTickTimer ??= setInterval(renderCapsule, 200);
    } else if (liveTickTimer !== null) {
      clearInterval(liveTickTimer);
      liveTickTimer = null;
    }
  }

  function deliverRpcResponses(responses) {
    if (!Array.isArray(responses)) return;
    for (const item of responses) {
      const p = cfg.rpcPending.get(item?.id);
      if (!p) continue;
      cfg.rpcPending.delete(item.id);
      clearTimeout(p.timer);
      if (item.ok) p.resolve(item.data);
      else p.reject(new Error(item.error || `HTTP ${item.status || 500}`));
    }
  }

  function callViaCdp(path, method, body) {
    return new Promise((resolve, reject) => {
      const id = `ov_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const timer = setTimeout(() => {
        cfg.rpcPending.delete(id);
        const index = cfg.rpcQueue.findIndex((req) => req?.id === id);
        if (index !== -1) cfg.rpcQueue.splice(index, 1);
        reject(new Error('请求已超时，请重试。'));
      }, 12_000);
      cfg.rpcPending.set(id, { timer, resolve, reject });
      cfg.rpcQueue.push({ id, path, method, body, expiresAt: Date.now() + 12_000 });
    });
  }

  // Create capsule host
  const capsuleHost = document.createElement('div');
  capsuleHost.id = CAPSULE_ID;
  const capsuleShadow = capsuleHost.attachShadow({ mode: 'open' });

  const CAPSULE_CSS = `
    :host { all: initial; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
    * { box-sizing: border-box; }
    .theme-dark, .theme-light { display: flex; }
    .theme-dark {
      color-scheme: dark;
      --cb-bg-pill: rgba(255, 255, 255, 0.05);
      --cb-bg-pill-hover: rgba(255, 255, 255, 0.08);
      --cb-border: rgba(255, 255, 255, 0.11);
      --cb-divider: rgba(255, 255, 255, 0.09);
      --cb-text: #ececef;
      --cb-muted: #a1a1aa;
      --cb-accent: #a5abff;
      --cb-accent-bg: rgba(139, 147, 255, 0.12);
      --cb-accent-tag: #c7caff;
      --cb-off-bg: rgba(255, 255, 255, 0.06);
      --cb-off-fg: #a1a1aa;
      --cb-on-bg: rgba(16, 185, 129, 0.16);
      --cb-on-fg: #6ee7b7;
      --cb-failed: #fb7185;
      --cb-quota-warn: #fcd34d; --cb-quota-warn-bg: rgba(251, 191, 36, 0.12);
      --cb-quota-err: #fecdd3; --cb-quota-err-bg: rgba(251, 113, 133, 0.12);
    }
    .theme-light {
      color-scheme: light;
      --cb-bg-pill: rgba(15, 23, 42, 0.035);
      --cb-bg-pill-hover: rgba(15, 23, 42, 0.06);
      --cb-border: rgba(15, 23, 42, 0.11);
      --cb-divider: rgba(15, 23, 42, 0.09);
      --cb-text: #18181b;
      --cb-muted: #71717a;
      --cb-accent: #5b5bd6;
      --cb-accent-bg: rgba(91, 91, 214, 0.10);
      --cb-accent-tag: #5b5bd6;
      --cb-off-bg: rgba(15, 23, 42, 0.05);
      --cb-off-fg: #71717a;
      --cb-on-bg: rgba(5, 150, 105, 0.12);
      --cb-on-fg: #047857;
      --cb-failed: #e11d48;
      --cb-quota-warn: #b45309; --cb-quota-warn-bg: rgba(217, 119, 6, 0.10);
      --cb-quota-err: #be123c; --cb-quota-err-bg: rgba(225, 29, 72, 0.09);
    }
    .pill-wrap {
      height: 24px;
      border-radius: 999px;
      border: 1px solid var(--cb-border);
      display: inline-flex;
      align-items: center;
      overflow: hidden;
      background: var(--cb-bg-pill);
      backdrop-filter: blur(10px);
      -webkit-app-region: no-drag;
      transition: background-color 150ms cubic-bezier(0.22, 1, 0.36, 1), border-color 150ms cubic-bezier(0.22, 1, 0.36, 1);
    }
    .pill-wrap:hover { background: var(--cb-bg-pill-hover); }
    .pill-wrap.running { border-color: color-mix(in srgb, var(--cb-accent) 48%, var(--cb-border)); }
    .pill-wrap.failed { border-color: color-mix(in srgb, var(--cb-failed) 52%, var(--cb-border)); }
    .pill-wrap.interrupted { border-color: color-mix(in srgb, var(--cb-quota-warn) 52%, var(--cb-border)); }
    .pill-switch, .pill { font-family: inherit; line-height: 1; }
    .pill-switch {
      height: 100%;
      padding: 0 8px;
      font-size: 11px;
      font-weight: 600;
      display: inline-flex;
      align-items: center;
      gap: 3px;
      border: none;
      border-right: 1px solid var(--cb-divider);
      cursor: pointer;
      white-space: nowrap;
      background: var(--cb-off-bg);
      color: var(--cb-off-fg);
      transition: background-color 150ms cubic-bezier(0.22, 1, 0.36, 1), color 150ms cubic-bezier(0.22, 1, 0.36, 1);
    }
    .pill-switch.is-on { background: var(--cb-on-bg); color: var(--cb-on-fg); }
    .pill-switch:hover { background: color-mix(in srgb, var(--cb-off-bg) 70%, var(--cb-bg-pill-hover)); }
    .pill-switch.is-on:hover { background: color-mix(in srgb, var(--cb-on-bg) 70%, var(--cb-bg-pill-hover)); }
    .pill {
      height: 100%;
      padding: 0 9px;
      gap: 6px;
      font-size: 11.5px;
      font-weight: 500;
      display: inline-flex;
      align-items: center;
      white-space: nowrap;
      border: none;
      background: transparent;
      color: var(--cb-text);
      cursor: pointer;
      user-select: none;
      transition: background-color 150ms cubic-bezier(0.22, 1, 0.36, 1), color 150ms cubic-bezier(0.22, 1, 0.36, 1);
    }
    .pill:hover { background: var(--cb-bg-pill-hover); }
    .pill[aria-busy="true"] { cursor: progress; }
    .pill-refresh, .pill-hide {
      height: 100%;
      padding: 0 7px;
      border: none;
      border-left: 1px solid var(--cb-divider);
      background: transparent;
      color: var(--cb-muted);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      opacity: .78;
      -webkit-app-region: no-drag;
      transition: background-color 150ms cubic-bezier(0.22, 1, 0.36, 1), color 150ms cubic-bezier(0.22, 1, 0.36, 1), opacity 150ms ease;
    }
    .pill-refresh { padding-right: 5px; padding-left: 6px; }
    .pill-refresh:hover, .pill-hide:hover { color: var(--cb-text); background: var(--cb-bg-pill-hover); opacity: 1; }
    .pill-refresh:disabled { cursor: progress; }
    .pill-refresh.is-spinning svg { animation: cap-spin 0.75s linear infinite; }
    @keyframes cap-spin { to { transform: rotate(360deg); } }
    button:focus-visible { outline: 2px solid currentColor; outline-offset: -3px; }
    .brand-icon { width: 14px; height: 14px; flex: none; }
    .brand-icon.running { animation: pulse 1.3s ease-in-out infinite; }
    @keyframes pulse { 50% { transform: scale(1.08); opacity: .68; } }
    .pill-tag {
      padding: 1px 6px;
      border-radius: 999px;
      background: var(--cb-accent-bg);
      color: var(--cb-accent-tag);
      border: 0;
      font-size: 11px;
      font-weight: 600;
    }
    .pill-quota { color: var(--cb-muted); font-size: 11px; font-weight: 500; font-variant-numeric: tabular-nums; }
    .pill-quota:empty { display: none; }
    .pill-quota.is-warn, .pill-quota.is-err, .pill-quota.is-stale { padding: 2px 5px; border-radius: 999px; }
    .pill-quota.is-warn, .pill-quota.is-stale { color: var(--cb-quota-warn); background: var(--cb-quota-warn-bg); }
    .pill-quota.is-err { color: var(--cb-quota-err); background: var(--cb-quota-err-bg); }
    .pill-count { color: var(--cb-accent-tag); font-variant-numeric: tabular-nums; }
    @media (max-width: 1000px) {
      .pill { gap: 4px; padding-inline: 6px; }
      .pill-tag { display: none; }
      #cap-label { max-width: 205px; overflow: hidden; text-overflow: ellipsis; }
    }
    @media (max-width: 760px) {
      .pill-quota:not(.is-warn):not(.is-err):not(.is-stale) { display: none; }
      #cap-label { max-width: 145px; }
    }
    @media (prefers-reduced-motion: reduce) {
      .brand-icon.running, .pill-refresh.is-spinning svg { animation: none; }
      .pill-wrap, .pill-switch, .pill, .pill-refresh, .pill-hide { transition-duration: 0.01ms; }
    }
  `;

  capsuleShadow.innerHTML = `<style>${CAPSULE_CSS}</style><div id="root"></div>`;
  const capsuleRoot = capsuleShadow.getElementById('root');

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

  function dockInMenuBar(menuBar) {
    let slot = menuBar.querySelector(`#${TOPBAR_SLOT_ID}`) || document.getElementById(TOPBAR_SLOT_ID);
    if (!slot) {
      slot = document.createElement('div');
      slot.id = TOPBAR_SLOT_ID;
    }
    if (slot.parentElement !== menuBar || menuBar.lastElementChild !== slot) menuBar.appendChild(slot);
    setDockStyle(slot, TOPBAR_SLOT_STYLE);
    setDockStyle(capsuleHost, DOCK_STYLE);
    const codexNode = slot.querySelector('#agy-codex-bridge-capsule');
    if (codexNode) {
      if (capsuleHost.parentElement !== slot || capsuleHost.nextElementSibling !== codexNode) {
        slot.insertBefore(capsuleHost, codexNode);
      }
    } else if (capsuleHost.parentElement !== slot) {
      slot.appendChild(capsuleHost);
    }
  }

  function ensureMounted() {
    if (disposed || hidingGlobalCapsule || isCapsuleHiddenNow()) {
      capsuleHost.remove();
      removeEmptyTopbarSlot();
      return;
    }
    const mode = state?.settings?.capsuleDockMode || 'dual';
    if (mode === 'composer') {
      const comp = findComposerToolbar();
      if (comp?.container && comp.refNode) {
        const codexComp = comp.container.querySelector('#agy-codex-bridge-capsule');
        const refNode = codexComp || comp.refNode;
        setDockStyle(capsuleHost, PANE_STYLE);
        if (capsuleHost.parentElement !== comp.container || capsuleHost.nextElementSibling !== refNode) {
          comp.container.insertBefore(capsuleHost, refNode);
        }
        removeEmptyTopbarSlot();
        return;
      }
    } else {
      const menuBar = document.querySelector('[data-testid="title-menu-bar"]');
      if (menuBar) {
        dockInMenuBar(menuBar);
        return;
      }
    }

    const titlebar = document.querySelector('[class*="@container/titlebar"]');
    const rightGroup = titlebar?.querySelector(':scope > div.shrink-0') || titlebar?.lastElementChild || null;
    if (rightGroup && rightGroup !== titlebar?.firstElementChild) {
      setDockStyle(capsuleHost, PANE_STYLE);
      const umNode = rightGroup.querySelector('#ag-usage-monitor-capsule');
      const codexNode = rightGroup.querySelector('#agy-codex-bridge-capsule');
      if (umNode) {
        const targetBefore = codexNode || umNode;
        if (capsuleHost.parentElement !== rightGroup || capsuleHost.nextElementSibling !== targetBefore) {
          rightGroup.insertBefore(capsuleHost, targetBefore);
        }
      } else if (codexNode) {
        if (capsuleHost.parentElement !== rightGroup || capsuleHost.previousElementSibling !== codexNode) {
          rightGroup.insertBefore(capsuleHost, codexNode.nextElementSibling);
        }
      } else if (rightGroup.firstElementChild !== capsuleHost) {
        rightGroup.insertBefore(capsuleHost, rightGroup.firstElementChild);
      }
    } else {
      setDockStyle(capsuleHost, 'position:fixed;top:4px;right:380px;z-index:2147482000;display:inline-flex;align-items:center;-webkit-app-region:no-drag;');
      if (capsuleHost.parentElement !== document.body) document.body.appendChild(capsuleHost);
    }
    removeEmptyTopbarSlot();
  }

  async function toggleStepCodeAccess() {
    const cid = getCurrentConversationId();
    if (!cid) {
      if (pendingAccess.has(null)) return;
      const previousPending = pendingNewConvAccess;
      const previousSnapshot = state.pendingNewConversationAccess;
      const nextEnabled = !isConversationEnabled(null);
      acknowledgedNewConv = null;
      pendingNewConvAccess = nextEnabled;
      state.pendingNewConversationAccess = nextEnabled;
      pendingAccess.set(null, nextEnabled);
      renderCapsule();
      try {
        const res = await callViaCdp('/api/access', 'POST', { pendingNewConversation: true, enabled: nextEnabled });
        if (res?.settings) state.settings = res.settings;
        const promotedCid = res?.stepcodeAccess?.conversationId;
        if (promotedCid) {
          const summary = res?.conversationStates?.[promotedCid] || { conversationId: promotedCid, enabled: res.stepcodeAccess.enabled };
          state.conversationStates = { ...state.conversationStates, [promotedCid]: summary };
          acknowledgedNewConv = { cid: promotedCid, enabled: res.stepcodeAccess.enabled, expiresAt: Date.now() + 12_000 };
          if (Number.isFinite(summary.updatedAt)) acknowledgedAccess.set(promotedCid, summary);
          if (getCurrentConversationId() === promotedCid) pendingNewConvAccess = res?.pendingNewConversationAccess ?? null;
        } else {
          pendingNewConvAccess = typeof res?.pendingNewConversationAccess === 'boolean' ? res.pendingNewConversationAccess : null;
        }
        if (res?.stepcodeAccess?.conversationId == null) state.stepcodeAccess = res.stepcodeAccess;
        if (res?.pendingNewConversationAccess !== undefined) state.pendingNewConversationAccess = res.pendingNewConversationAccess;
        else if (!promotedCid) state.pendingNewConversationAccess = pendingNewConvAccess;
        if (!promotedCid) {
          acknowledgedNewConv = { cid: null, enabled: res?.stepcodeAccess?.enabled ?? nextEnabled, expiresAt: Date.now() + 12_000 };
        }
      } catch {
        if (!getCurrentConversationId()) {
          pendingNewConvAccess = previousPending;
          state.pendingNewConversationAccess = previousSnapshot;
        }
      } finally {
        pendingAccess.delete(null);
        if (!disposed) renderCapsule();
      }
      return;
    }
    if (pendingAccess.has(cid)) return;
    const nextEnabled = !isConversationEnabled(cid);
    pendingAccess.set(cid, nextEnabled);
    if (state.stepcodeAccess?.conversationId !== cid) state.effectiveDefaults = {};
    state.stepcodeAccess = { conversationId: cid, enabled: nextEnabled, scope: 'conversation' };
    displayAccess(cid, nextEnabled);
    renderCapsule();
    try {
      const res = await callViaCdp('/api/access', 'POST', { conversationId: cid, enabled: nextEnabled });
      if (res?.settings) state.settings = res.settings;
      const summary = res?.conversationStates?.[cid];
      if (summary) {
        state.conversationStates[cid] = summary;
        if (Number.isFinite(summary.updatedAt)) acknowledgedAccess.set(cid, summary);
      }
      displayAccess(cid, res?.stepcodeAccess?.enabled ?? nextEnabled);
      if (state.stepcodeAccess.conversationId === cid && res?.stepcodeAccess) {
        state.stepcodeAccess = res.stepcodeAccess;
        if (res.effectiveDefaults) state.effectiveDefaults = res.effectiveDefaults;
      }
    } catch {
      displayAccess(cid, !nextEnabled);
    } finally {
      pendingAccess.delete(cid);
      renderCapsule();
    }
  }

  async function refreshStepCodeQuota() {
    if (refreshingQuota) return;
    const cid = getCurrentConversationId();
    const requestedProvider = quotaProviderForConversation(cid);
    refreshingQuota = true;
    quotaRefreshFailure = null;
    renderCapsule();
    try {
      const res = await callViaCdp('/api/refresh', 'POST', { conversationId: cid });
      if (disposed || getCurrentConversationId() !== cid) return;
      const provider = quotaProviderForConversation(cid);
      const responseProvider = res?.quota?.provider || res?.effectiveDefaults?.provider || requestedProvider;
      if (provider && responseProvider && provider !== responseProvider) return;
      if (res?.quota) {
        state.quota = res.quota;
        state.quotaConversationId = cid;
        if (res.quota.error) quotaRefreshFailure = { cid, provider: responseProvider, at: res.quota.checkedAt ?? Date.now() };
      }
      if (res?.effectiveDefaults) state.effectiveDefaults = res.effectiveDefaults;
      if (res?.configDefaults) state.configDefaults = res.configDefaults;
    } catch {
      if (!disposed && getCurrentConversationId() === cid) quotaRefreshFailure = { cid, provider: requestedProvider, at: Date.now() };
    } finally {
      refreshingQuota = false;
      if (!disposed) renderCapsule();
    }
  }

  async function hideCapsule() {
    if (disposed) return;
    const cid = getCurrentConversationId();
    if (!cid) {
      if (hidingGlobalCapsule) return;
      hidingGlobalCapsule = true;
      capsuleHost.style.display = 'none';
      try {
        await callViaCdp('/api/capsule-visibility', 'POST', { visible: false });
        dispose();
      } catch {
        hidingGlobalCapsule = false;
        if (!disposed) {
          ensureMounted();
          renderCapsule();
        }
      }
      return;
    }
    if (pendingVisibility.has(cid)) return;
    const prevHidden = isConversationCapsuleHidden(cid);
    pendingVisibility.set(cid, true);
    displayCapsuleHidden(cid, true);
    renderCapsule();
    try {
      const res = await callViaCdp('/api/capsule-visibility', 'POST', { conversationId: cid, visible: false });
      if (res?.settings) state.settings = res.settings;
      const summary = res?.conversationStates?.[cid];
      const acknowledged = { ...getConvSummary(cid), ...summary, capsuleHidden: true,
        updatedAt: summary?.updatedAt ?? Date.now() };
      state.conversationStates = { ...state.conversationStates, [cid]: acknowledged };
      acknowledgedVisibility.set(cid, acknowledged);
    } catch {
      displayCapsuleHidden(cid, prevHidden);
    } finally {
      pendingVisibility.delete(cid);
      if (!disposed) {
        ensureMounted();
        renderCapsule();
      }
    }
  }

  function renderCapsule() {
    const prefTheme = state?.settings?.uiTheme || 'auto';
    currentTheme = (prefTheme === 'dark' || prefTheme === 'light') ? prefTheme : detectTheme();
    const themeCls = currentTheme === 'light' ? 'theme-light' : 'theme-dark';
    const cid = getCurrentConversationId();
    if (lastRenderedCid === null && cid !== null) {
      const armed = pendingNewConvAccess ?? state.pendingNewConversationAccess;
      if (typeof armed === 'boolean' && !getConvSummary(cid) && !pendingAccess.has(cid)) {
        displayAccess(cid, armed);
        acknowledgedNewConv = { cid, enabled: armed, expiresAt: Date.now() + 12_000 };
        pendingAccess.set(cid, armed);
        void callViaCdp('/api/access', 'POST', { conversationId: cid, enabled: armed, claimPending: true }).then((res) => {
          const summary = res?.conversationStates?.[cid];
          if (summary) {
            state.conversationStates = { ...state.conversationStates, [cid]: summary };
            if (Number.isFinite(summary.updatedAt)) acknowledgedAccess.set(cid, summary);
          }
          if (typeof res?.stepcodeAccess?.enabled === 'boolean') displayAccess(cid, res.stepcodeAccess.enabled);
          if (res?.pendingNewConversationAccess !== undefined) state.pendingNewConversationAccess = res.pendingNewConversationAccess;
          acknowledgedNewConv = null;
        }).catch(() => {
          acknowledgedNewConv = null;
          if (getCurrentConversationId() === cid) {
            const conversationStates = { ...state.conversationStates };
            delete conversationStates[cid];
            state.conversationStates = conversationStates;
          }
        }).finally(() => {
          pendingAccess.delete(cid);
          if (!disposed) renderCapsule();
        });
      }
      if (acknowledgedNewConv?.cid === cid) pendingNewConvAccess = null;
    }
    lastRenderedCid = cid;
    if (isCapsuleHiddenNow(cid)) {
      lastRenderSig = '';
      capsuleHost.remove();
      removeEmptyTopbarSlot();
      return;
    }
    if (!capsuleHost.parentElement) ensureMounted();
    const isOn = isConversationEnabled(cid);
    const myJobs = cid ? (state.activeJobs || []).filter((j) => j.conversationId === cid) : [];
    const active = myJobs[0];
    const latestHist = cid ? (state.history || []).find((h) => h.conversationId === cid) : null;
    const conv = getConvSummary(cid);
    const eff = cid && state.stepcodeAccess?.conversationId === cid ? state.effectiveDefaults : null;
    const configuredModel = !isAgentAuto(state.settings?.defaultModel) ? state.settings?.defaultModel : null;
    const configuredEffort = !isAgentAuto(state.settings?.defaultReasoningEffort) ? state.settings?.defaultReasoningEffort : null;
    const selectedModel = eff?.model || conv?.effectiveModel || configuredModel || state.configDefaults?.model;
    const model = active?.model || selectedModel || 'step-5';
    const mName = shortModel(model);
    const effort = active?.reasoningEffort || eff?.reasoningEffort || conv?.effectiveReasoningEffort || configuredEffort || state.configDefaults?.defaultThinkingLevel || 'max';
    const autoModel = Boolean(eff?.agentAutoModel ?? conv?.agentAutoModel ?? isAgentAuto(conv?.model || state.settings?.defaultModel));
    const autoEffort = Boolean(eff?.agentAutoReasoningEffort ?? conv?.agentAutoReasoningEffort ?? isAgentAuto(conv?.reasoningEffort || state.settings?.defaultReasoningEffort));
    const maxAutoEffort = eff?.maxAutoReasoningEffort || conv?.maxAutoReasoningEffort || state.settings?.autoMaxReasoningEffort || 'max';
    const activeAuto = active?.selectionSource === 'agent_auto' || Boolean(active?.autoSelected?.model || active?.autoSelected?.effort);
    const activeAutoEffort = active?.autoSelected?.effort === true || (active?.selectionSource === 'agent_auto' && !active?.autoSelected);
    const effortTag = active
      ? activeAutoEffort ? `智选 ${effort}` : effort
      : autoEffort ? `智选≤${maxAutoEffort}` : effort;
    const provider = quotaProviderForConversation(cid);
    const quota = (state.quotaConversationId !== undefined && state.quotaConversationId !== cid)
      || (provider && state.quota?.provider && state.quota.provider !== provider) ? null : state.quota;
    const failureForQuota = quotaRefreshFailure && quotaRefreshFailure.cid === cid
      && (!quotaRefreshFailure.provider || quotaRefreshFailure.provider === (quota?.provider || provider));
    const recovered = failureForQuota && quota?.available && !quota.error && !quota.stale && quota.checkedAt > quotaRefreshFailure.at;
    if (recovered) quotaRefreshFailure = null;
    const quotaStale = Boolean((failureForQuota && !recovered) || quota?.error || quota?.stale);
    if (quota?.available && !quotaStale) lastGoodQuota = { cid, provider: quota.provider || provider, quota };
    const displayQuota = quota?.available ? quota : quotaStale && lastGoodQuota?.cid === cid
      && (!provider || lastGoodQuota.provider === provider) ? lastGoodQuota.quota : null;
    const remaining = displayQuota?.primary?.remainingPercent;
    const qText = displayQuota?.unlimited ? '无限' : remaining != null ? `余 ${remaining}%` : '';
    const quotaLevel = remaining == null || displayQuota?.unlimited ? ''
      : remaining <= QUOTA_ERR_PERCENT ? ' is-err' : remaining <= QUOTA_WARN_PERCENT ? ' is-warn' : '';
    const quotaText = quotaStale ? [qText, '过期'].filter(Boolean).join(' · ') : qText;

    const liveSpeed = fmtTokPerSec(active?.liveTokPerSec);
    const liveLabel = active
      ? `StepCode · ${mName} · ${fmtDur(getLiveElapsedMs(active))}${liveSpeed ? ` · ${liveSpeed} tok/s` : ''}`
      : autoModel ? 'StepCode · 智选' : `StepCode · ${mName}`;
    const sidebarOpenFailed = failedSidebarOpenFor === cid;
    const sidebarHintText = sidebarHint?.cid === cid ? sidebarHint.text : null;
    const label = openingSidebar ? '正在打开…' : liveLabel + (sidebarOpenFailed ? ' · 打开失败' : sidebarHintText ? ` · ${sidebarHintText}` : '');
    const failure = cid ? (state.recentFailures || []).find((item) => item.conversationId === cid) || latestHist : null;
    const failureAge = Date.now() - Date.parse(failure?.finishedAt);
    const recentFailure = ['failed', 'interrupted'].includes(failure?.status) && failureAge >= 0 && failureAge < 30_000;
    const statusClass = active ? ' running' : recentFailure ? ` ${failure.status}` : '';

    const pending = pendingAccess.has(cid);
    const refreshTitle = quotaStale ? '额度数据已过期，点击重试' : '立即刷新 StepCode 剩余额度';
    const modelProvider = (active && state.configDefaults?.defaultProvider) || provider;
    const fullModel = active?.modelFullId || (modelProvider && !model.includes('/') ? `${modelProvider}/${model}` : model);
    const amount = displayQuota?.unlimited ? '' : formatQuotaAmount(displayQuota);
    const switchTitle = !cid
      ? isOn ? '已为新建对话预开启 StepCode（发送首条消息自动生效，点击取消）' : '为即将新建的对话预开启 StepCode（发送首条消息自动生效）'
      : isOn ? '关闭当前对话的 StepCode 调用' : '开启当前对话的 StepCode 调用';
    const capTitle = [
      sidebarOpenFailed ? '打开失败，可从右侧栏插件菜单进入 StepCode Bridge'
        : !cid ? '发送首条消息后可打开右侧 StepCode Bridge 面板'
          : sidebarHintText || '点击直接打开右侧 StepCode Bridge 面板',
      `模型 ${fullModel} · 思考档位 ${effort}`,
      (active ? activeAuto : autoModel || autoEffort) && '（Gemini 智能选型）',
      active && `阶段 ${phaseZhMap[active.phase] || active.phase || '执行中'}${myJobs.length > 1 ? ` · ${myJobs.length} 项任务` : ''}`,
      active?.lastStep && `最近步骤 ${active.lastStep}`,
      !active && recentFailure && `${failure.status === 'interrupted' ? '任务已中断' : '任务已失败'}${failure.error ? ` · ${failure.error}` : ''}`,
      (qText || amount) && `额度 ${[qText, amount].filter(Boolean).join(' · ')}`,
      quotaStale && '额度数据已过期，可点击刷新重试',
    ].filter(Boolean).join('\n');
    const sig = JSON.stringify([cid, themeCls, isOn, pending, statusClass, model, effortTag, autoModel, autoEffort, maxAutoEffort, active?.selectionSource, quotaText, quotaLevel, quotaStale, refreshingQuota, myJobs.length]);
    const updatePanelButton = () => {
      const button = capsuleShadow.getElementById('cap-btn');
      if (button?.getAttribute('title') !== capTitle) button?.setAttribute('title', capTitle);
      if (button?.getAttribute('aria-busy') !== String(openingSidebar)) button?.setAttribute('aria-busy', String(openingSidebar));
    };
    if (sig === lastRenderSig && capsuleRoot.firstChild) {
      // Preserve the buttons and their focus when only elapsed time or speed changes.
      const labelNode = capsuleShadow.getElementById('cap-label');
      if (labelNode && labelNode.textContent !== label) labelNode.textContent = label;
      updatePanelButton();
      return;
    }
    lastRenderSig = sig;

    capsuleRoot.innerHTML = `
      <div class="${themeCls}">
        <div class="pill-wrap${statusClass}">
          <button type="button" role="switch" aria-checked="${isOn}" aria-label="当前对话的 StepCode 开关" class="pill-switch ${isOn ? 'is-on' : ''}" id="cap-switch" ${pending ? 'disabled' : ''} title="${switchTitle}">
            <span>${isOn ? '● 开' : '○ 关'}</span>
          </button>
          <button type="button" class="pill" id="cap-btn" title="${esc(capTitle)}" aria-busy="${openingSidebar}">
            <svg class="brand-icon${active ? ' running' : ''}" width="14" height="14" viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="12" cy="12" r="11.6" fill="#000000" stroke="rgba(255,255,255,0.28)" stroke-width="0.7"/>
              <path fill="#FFFFFF" d="M8.762 19.614H4.376v-4.386h4.386v4.386zm5.423 0H9.798v-4.386h4.387v4.386zm0-5.42H9.798V9.81h4.387v4.386zm0-5.418H9.798V4.39h4.387v4.386zm5.422-.004h-4.386V4.386h4.386v4.386z"/>
            </svg>
            <span id="cap-label">${esc(label)}</span>
            <span class="pill-tag">${esc(effortTag)}</span>
            <span class="pill-quota${quotaLevel}${quotaStale ? ' is-stale' : ''}">${esc(quotaText)}</span>
            ${myJobs.length > 1 ? `<span class="pill-count" aria-label="另有 ${myJobs.length - 1} 项运行中">+${myJobs.length - 1}</span>` : ''}
          </button>
          <button type="button" class="pill-refresh ${refreshingQuota ? 'is-spinning' : ''}" id="cap-refresh" ${refreshingQuota ? 'disabled' : ''} title="${refreshTitle}" aria-label="刷新额度" aria-busy="${refreshingQuota}">
            <svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.67"/>
              <path d="M13.5 2.5v2.6h-2.6"/>
            </svg>
          </button>
          <button type="button" class="pill-hide" id="cap-hide" title="隐藏当前对话的悬浮胶囊（切换其他对话不受影响，可在右侧面板随时恢复）" aria-label="隐藏悬浮胶囊">
            <svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">
              <path d="M4 4l8 8M12 4l-8 8"/>
            </svg>
          </button>
        </div>
      </div>
    `;
    updatePanelButton();
    capsuleShadow.getElementById('cap-switch')?.addEventListener('click', (e) => {
      e.stopPropagation();
      void toggleStepCodeAccess();
    });
    capsuleShadow.getElementById('cap-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      void openRightSidebar();
    });
    capsuleShadow.getElementById('cap-refresh')?.addEventListener('click', (e) => {
      e.stopPropagation();
      void refreshStepCodeQuota();
    });
    capsuleShadow.getElementById('cap-hide')?.addEventListener('click', (e) => {
      e.stopPropagation();
      void hideCapsule();
    });
  }

  ensureMounted();
  renderCapsule();
  syncLiveTick();
  window.addEventListener('popstate', renderCapsule);
  window.addEventListener('hashchange', renderCapsule);
  window.navigation?.addEventListener('currententrychange', renderCapsule);
  let routeFrame = null;
  if (!window.navigation && window.requestAnimationFrame) {
    // Older hosts do not emit a navigation event for history.pushState/replaceState.
    let pathname = window.location.pathname;
    const checkRoute = () => {
      if (pathname !== window.location.pathname) {
        pathname = window.location.pathname;
        renderCapsule();
      }
      routeFrame = window.requestAnimationFrame(checkRoute);
    };
    routeFrame = window.requestAnimationFrame(checkRoute);
  }
  dockTimer = setInterval(() => {
    ensureMounted();
    renderCapsule();
  }, 1500);

  window[GLOBAL_KEY] = {
    version: cfg.version || '1.6.1',
    isOpen: () => false,
    getState: () => state,
    updateState(next) {
      if (disposed || !next) return;
      state = next;
      stateReceivedAt = Date.now();
      syncLiveTick();
      if (pendingNewConvAccess !== null || pendingAccess.has(null)) {
        state.pendingNewConversationAccess = pendingNewConvAccess ?? state.pendingNewConversationAccess;
      }
      if (acknowledgedNewConv) {
        if (Date.now() > acknowledgedNewConv.expiresAt) {
          acknowledgedNewConv = null;
        } else if (acknowledgedNewConv.cid == null) {
          const defaultEnabled = Boolean(state.settings?.defaultStepCodeEnabled);
          const pending = state.pendingNewConversationAccess;
          if (pending === acknowledgedNewConv.enabled || (pending == null && acknowledgedNewConv.enabled === defaultEnabled)) {
            acknowledgedNewConv = null;
          } else {
            state.pendingNewConversationAccess = acknowledgedNewConv.enabled === defaultEnabled ? null : acknowledgedNewConv.enabled;
            state.stepcodeAccess = { enabled: acknowledgedNewConv.enabled, conversationId: null,
              scope: state.pendingNewConversationAccess !== null ? 'pending_new_conversation' : 'default',
              defaultStepCodeEnabled: defaultEnabled };
          }
        } else {
          const summary = getConvSummary(acknowledgedNewConv.cid);
          if (summary?.enabled === acknowledgedNewConv.enabled && Number.isFinite(summary?.updatedAt)) {
            acknowledgedNewConv = null;
          } else {
            state.conversationStates = { ...state.conversationStates,
              [acknowledgedNewConv.cid]: { ...summary, conversationId: acknowledgedNewConv.cid, enabled: acknowledgedNewConv.enabled } };
            displayAccess(acknowledgedNewConv.cid, acknowledgedNewConv.enabled);
          }
        }
      }
      // HTTP acknowledgements can arrive ahead of an older CDP snapshot already in flight.
      for (const [cid, summary] of acknowledgedAccess) {
        if (getConvSummary(cid)?.updatedAt >= summary.updatedAt) acknowledgedAccess.delete(cid);
        else {
          state.conversationStates = { ...state.conversationStates, [cid]: summary };
          displayAccess(cid, summary.enabled);
        }
      }
      for (const [cid, enabled] of pendingAccess) if (cid !== null) displayAccess(cid, enabled);
      for (const [cid, summary] of acknowledgedVisibility) {
        if (getConvSummary(cid)?.updatedAt >= summary.updatedAt) acknowledgedVisibility.delete(cid);
        else state.conversationStates = { ...state.conversationStates, [cid]: summary };
      }
      for (const [cid, capsuleHidden] of pendingVisibility) displayCapsuleHidden(cid, capsuleHidden);
      ensureMounted();
      renderCapsule();
    },
    deliverRpcResponses,
    dispose() {
      disposed = true;
      clearInterval(dockTimer);
      clearSidebarHint();
      clearSidebarFailure();
      syncLiveTick();
      window.removeEventListener('popstate', renderCapsule);
      window.removeEventListener('hashchange', renderCapsule);
      window.navigation?.removeEventListener('currententrychange', renderCapsule);
      if (routeFrame !== null) window.cancelAnimationFrame(routeFrame);
      capsuleHost.remove();
      removeEmptyTopbarSlot();
      try { document.getElementById(PORTAL_ID)?.remove(); } catch {}
      delete window[GLOBAL_KEY];
    },
  };
})();
