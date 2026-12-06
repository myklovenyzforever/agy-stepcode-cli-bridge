/**
 * @fileoverview Self-contained Floating Capsule injected into Antigravity main windows via CDP.
 */
(() => {
  const GLOBAL_KEY = '__AGYStepCodeBridgeOverlay';
  const CONFIG_KEY = '__AGYStepCodeBridgeConfig';
  const CAPSULE_ID = 'agy-stepcode-bridge-capsule';
  const PORTAL_ID = 'agy-stepcode-bridge-portal';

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
    },
    conversationStates: {},
    stepcodeAccess: { enabled: false, conversationId: null },
    effectiveDefaults: { model: null, reasoningEffort: null, sandbox: 'workspace-write' },
    models: [],
    quota: null,
    activeJobs: [],
    history: [],
  };
  let stateReceivedAt = carryState?.snapshotAt ?? Date.now();
  let disposed = false;
  let dockTimer = null;
  let liveTickTimer = null;
  let lastRenderSig = '';
  let openingSidebar = false;
  let refreshingQuota = false;
  let failedQuotaRefreshFor;
  let currentTheme = 'dark';
  const pendingAccess = new Map();
  const acknowledgedAccess = new Map();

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

  function isConversationEnabled(cid) {
    const conv = getConvSummary(cid);
    if (conv) return Boolean(conv.enabled);
    if (cid && state.stepcodeAccess?.conversationId === cid) return Boolean(state.stepcodeAccess.enabled);
    return Boolean(state.settings?.defaultStepCodeEnabled);
  }

  function displayAccess(cid, enabled) {
    state.conversationStates = { ...state.conversationStates, [cid]: { ...getConvSummary(cid), conversationId: cid, enabled } };
    if (state.stepcodeAccess?.conversationId === cid) state.stepcodeAccess = { ...state.stepcodeAccess, enabled };
  }

  async function openRightSidebar() {
    if (openingSidebar) return;
    openingSidebar = true;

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
      openingSidebar = false;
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
        reject(new Error('Bridge request timeout'));
      }, 12_000);
      cfg.rpcPending.set(id, { timer, resolve, reject });
      cfg.rpcQueue.push({ id, path, method, body });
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
      --cb-bg-pill: #0f172a;
      --cb-bg-pill-hover: #1e293b;
      --cb-border: #64748b;
      --cb-text: #f8fafc;
      --cb-muted: #cbd5e1;
      --cb-accent: #38bdf8;
      --cb-accent-bg: rgba(56, 189, 248, .18);
      --cb-accent-tag: #bae6fd;
      --cb-off: #e11d48;
      --cb-failed: #fb7185;
    }
    .theme-light {
      color-scheme: light;
      --cb-bg-pill: #ffffff;
      --cb-bg-pill-hover: #f3f4f6;
      --cb-border: #94a3b8;
      --cb-text: #0f172a;
      --cb-muted: #334155;
      --cb-accent: #0160FF;
      --cb-accent-bg: #e0efff;
      --cb-accent-tag: #004acc;
      --cb-off: #dc2626;
      --cb-failed: #e87991;
    }
    .pill-wrap {
      height: 24px; border-radius: 999px; border: 1px solid var(--cb-border);
      display: inline-flex; align-items: center; overflow: hidden;
      background: var(--cb-bg-pill); -webkit-app-region: no-drag;
    }
    .pill-wrap:hover, .pill-wrap.running { border-color: var(--cb-accent); }
    .pill-wrap.running { box-shadow: 0 0 0 2px var(--cb-accent-bg); }
    .pill-wrap.failed { border-color: var(--cb-failed); }
    .pill-switch, .pill { font-family: inherit; line-height: 1; }
    .pill-switch {
      height: 100%; padding: 0 8px; font-size: 11px; font-weight: 700;
      display: inline-flex; align-items: center; gap: 3px; border: none;
      border-right: 1px solid var(--cb-border); cursor: pointer; white-space: nowrap;
      background: var(--cb-off); color: #ffffff;
    }
    .pill-switch.is-on { background: #059669; }
    .pill-switch:hover { filter: brightness(1.08); }
    .pill {
      height: 100%; padding: 0 9px; gap: 6px; font-size: 11.5px; font-weight: 600;
      display: inline-flex; align-items: center; white-space: nowrap; border: none;
      background: transparent; color: var(--cb-text); cursor: pointer; user-select: none;
    }
    .pill:hover { background: var(--cb-bg-pill-hover); }
    .pill-refresh {
      height: 100%; padding: 0 7px 0 5px; border: none;
      border-left: 1px solid color-mix(in srgb, var(--cb-border) 55%, transparent);
      background: transparent; color: var(--cb-muted); display: inline-flex;
      align-items: center; justify-content: center; cursor: pointer; -webkit-app-region: no-drag;
    }
    .pill-refresh:hover { color: var(--cb-text); background: var(--cb-bg-pill-hover); }
    .pill-refresh:disabled { cursor: progress; }
    .pill-refresh.is-spinning svg { animation: cap-spin 0.75s linear infinite; }
    @keyframes cap-spin { to { transform: rotate(360deg); } }
    button:focus-visible { outline: 2px solid currentColor; outline-offset: -3px; }
    .brand-icon { width: 14px; height: 14px; flex: none; }
    .brand-icon.running { animation: pulse 1.3s ease-in-out infinite; }
    @keyframes pulse { 50% { transform: scale(1.12); opacity: .65; } }
    @media (prefers-reduced-motion: reduce) {
      .brand-icon.running, .pill-refresh.is-spinning svg { animation: none; }
    }
    .pill-tag {
      padding: 1px 6px; border-radius: 999px; background: var(--cb-accent-bg);
      color: var(--cb-accent-tag); border: 1px solid var(--cb-accent); font-size: 11px; font-weight: 700;
    }
    .pill-quota { color: var(--cb-muted); font-size: 11px; font-weight: 600; font-variant-numeric: tabular-nums; }
    .pill-quota:empty { display: none; }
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
    if (disposed) return;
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
    if (!cid) return openRightSidebar();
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
    refreshingQuota = true;
    failedQuotaRefreshFor = undefined;
    renderCapsule();
    try {
      const res = await callViaCdp('/api/refresh', 'POST', { conversationId: cid });
      if (disposed || getCurrentConversationId() !== cid) return;
      if (res?.quota) state.quota = res.quota;
      if (res?.effectiveDefaults) state.effectiveDefaults = res.effectiveDefaults;
      if (res?.configDefaults) state.configDefaults = res.configDefaults;
    } catch {
      failedQuotaRefreshFor = cid;
    } finally {
      refreshingQuota = false;
      if (!disposed) renderCapsule();
    }
  }

  function renderCapsule() {
    const prefTheme = state?.settings?.uiTheme || 'auto';
    currentTheme = (prefTheme === 'dark' || prefTheme === 'light') ? prefTheme : detectTheme();
    const themeCls = currentTheme === 'light' ? 'theme-light' : 'theme-dark';
    const cid = getCurrentConversationId();
    const isOn = isConversationEnabled(cid);
    const active = cid ? (state.activeJobs || []).find((j) => j.conversationId === cid) || null : null;
    const latestHist = cid ? (state.history || []).find((h) => h.conversationId === cid) : null;
    const conv = getConvSummary(cid);
    const eff = cid && state.stepcodeAccess?.conversationId === cid ? state.effectiveDefaults : null;
    const mName = shortModel(active?.model || conv?.effectiveModel || eff?.model || state.settings?.defaultModel || state.configDefaults?.model || 'step-5');
    const effort = active?.reasoningEffort || conv?.effectiveReasoningEffort || eff?.reasoningEffort || state.settings?.defaultReasoningEffort || state.configDefaults?.defaultThinkingLevel || 'max';
    const quota = state.quota;
    const remaining = quota?.primary?.remainingPercent;
    const qText = quota?.available && quota.unlimited ? '无限'
      : quota?.available && remaining != null ? `余 ${remaining}%` : '';

    const liveSpeed = fmtTokPerSec(active?.liveTokPerSec);
    const label = active
      ? `StepCode · ${mName} · ${fmtDur(getLiveElapsedMs(active))}${liveSpeed ? ` · ${liveSpeed} tok/s` : ''}`
      : `StepCode · ${mName}`;
    const failureAge = Date.now() - Date.parse(latestHist?.finishedAt);
    const recentFailure = latestHist?.status === 'failed' && failureAge >= 0 && failureAge < 30_000;
    const statusClass = active ? ' running' : recentFailure ? ' failed' : '';

    const pending = pendingAccess.has(cid);
    const refreshTitle = failedQuotaRefreshFor === cid || quota?.error ? '额度刷新失败，点击重试' : '立即刷新 StepCode 剩余额度';
    const sig = `${cid}|${themeCls}|${isOn}|${pending}|${statusClass}|${mName}|${effort}|${qText}|${refreshingQuota}|${refreshTitle}`;
    if (sig === lastRenderSig && capsuleRoot.firstChild) {
      // Preserve the buttons and their focus when only elapsed time or speed changes.
      const labelNode = capsuleShadow.getElementById('cap-label');
      if (labelNode && labelNode.textContent !== label) labelNode.textContent = label;
      return;
    }
    lastRenderSig = sig;

    capsuleRoot.innerHTML = `
      <div class="${themeCls}">
        <div class="pill-wrap${statusClass}">
          <button type="button" role="switch" aria-checked="${isOn}" aria-label="当前对话的 StepCode 开关" class="pill-switch ${isOn ? 'is-on' : ''}" id="cap-switch" ${pending ? 'disabled' : ''} title="${isOn ? '关闭当前对话的 StepCode 调用' : '开启当前对话的 StepCode 调用'}">
            <span>${isOn ? '● 开' : '○ 关'}</span>
          </button>
          <button type="button" class="pill" id="cap-btn" title="点击直接打开右侧 StepCode Bridge 面板">
            <svg class="brand-icon${active ? ' running' : ''}" width="14" height="14" viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="12" cy="12" r="11.6" fill="#000000" stroke="rgba(255,255,255,0.28)" stroke-width="0.7"/>
              <path fill="#FFFFFF" d="M8.762 19.614H4.376v-4.386h4.386v4.386zm5.423 0H9.798v-4.386h4.387v4.386zm0-5.42H9.798V9.81h4.387v4.386zm0-5.418H9.798V4.39h4.387v4.386zm5.422-.004h-4.386V4.386h4.386v4.386z"/>
            </svg>
            <span id="cap-label">${esc(label)}</span>
            <span class="pill-tag">${esc(effort)}</span>
            <span class="pill-quota">${esc(qText)}</span>
          </button>
          <button type="button" class="pill-refresh ${refreshingQuota ? 'is-spinning' : ''}" id="cap-refresh" ${refreshingQuota ? 'disabled' : ''} title="${refreshTitle}" aria-label="刷新额度" aria-busy="${refreshingQuota}">
            <svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.67"/>
              <path d="M13.5 2.5v2.6h-2.6"/>
            </svg>
          </button>
        </div>
      </div>
    `;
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
    version: cfg.version || '1.2.1',
    isOpen: () => false,
    getState: () => state,
    updateState(next) {
      if (disposed || !next) return;
      state = next;
      stateReceivedAt = Date.now();
      syncLiveTick();
      // HTTP acknowledgements can arrive ahead of an older CDP snapshot already in flight.
      for (const [cid, summary] of acknowledgedAccess) {
        if (getConvSummary(cid)?.updatedAt >= summary.updatedAt) acknowledgedAccess.delete(cid);
        else {
          state.conversationStates = { ...state.conversationStates, [cid]: summary };
          displayAccess(cid, summary.enabled);
        }
      }
      for (const [cid, enabled] of pendingAccess) displayAccess(cid, enabled);
      ensureMounted();
      renderCapsule();
    },
    deliverRpcResponses,
    dispose() {
      disposed = true;
      clearInterval(dockTimer);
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
