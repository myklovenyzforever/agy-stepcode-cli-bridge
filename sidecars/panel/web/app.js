/**
 * @fileoverview AGY-StepCode-Bridge Right Sidecar Panel frontend inside Antigravity.
 */
(() => {
const rootEl = document.getElementById('app');
function getCurrentConvId() {
  return new URLSearchParams(window.location.search).get('conversationId')?.trim()
    || String(window.sidecar?.conversationId || '').trim();
}

let cachedWorkspacePath = '';
function decodeFileUriToPath(rawUri) {
  try {
    if (!rawUri) return '';
    const url = new URL(rawUri);
    if (url.protocol !== 'file:') return '';
    const path = decodeURIComponent(url.pathname);
    if (url.hostname) return `//${url.hostname}${path}`;
    return /^\/[a-z]:\//i.test(path) ? path.slice(1).replace(/\//g, '\\') : path;
  } catch {
    return '';
  }
}
// The host may leave this promise pending for the lifetime of a new chat.
void Promise.resolve().then(() => window.sidecar?.getWorkspaceUris?.()).then((uris) => {
  if (!cachedWorkspacePath) cachedWorkspacePath = decodeFileUriToPath(uris?.[0]);
}).catch(() => {});
try {
  window.sidecar?.onWorkspaceChange?.((uris) => {
    const p = decodeFileUriToPath(Array.isArray(uris) ? uris[0] : uris?.workspaceUris?.[0]);
    if (p) cachedWorkspacePath = p;
  });
} catch {}

let activeTab = 'monitor';
let state = {
  settings: {
    defaultModel: null,
    defaultReasoningEffort: null,
    autoMaxReasoningEffort: 'max',
    defaultSandbox: 'workspace-write',
    defaultUiLockOverride: true,
    syncToConfigToml: false,
    capsuleDockMode: 'dual',
    uiTheme: 'auto',
    defaultStepCodeEnabled: false,
    defaultWaitSec: 90,
    idleTimeoutSec: 0,
    maxRuntimeSec: 0,
  },
  stepcodeAccess: {
    enabled: false,
    conversationId: null,
    scope: 'conversation_default',
    defaultStepCodeEnabled: false,
  },
  configDefaults: {},
  effectiveDefaults: {},
  models: [],
  quota: null,
  diagnostics: {},
  activeJobs: [],
  conversationId: null,
  conversationState: null,
  conversationStates: {},
  conversationActiveJobs: [],
  conversationHistory: [],
  conversationGroups: [],
  threads: [],
};
let manualSelectedJobId = null;
let inspectorDetail = null;
let detailRequestKey = '';
let historySearch = '';
let historySearchDraft = '';
let historySearchTimer = null;
let historyModel = '';
let historyScope = 'grouped';
let steerDraft = '';
let toastTimer = null;
let lastDynamicSig = '';
let lastAccessSig = '';
let lastControlSig = '';
let lastActiveListSig = '';
let lastInspectorSig = '';
let lastHistListSig = '';
let lastHistoryOptions = '';
let currentPoll = null;
let lastPollStartedAt = 0;
let lastPollConversationId = '';
let pollFailures = 0;
let refreshingQuota = false;
let threadPreview = null;
let forkedThreadId = '';
const pendingThreadActions = new Map();
const LIVE_POLL_MS = 1600;
const IDLE_POLL_MS = 4800;
const QUOTA_WARN_PERCENT = 25;
const QUOTA_ERR_PERCENT = 10;
const AGENT_AUTO_VALUE = '__agent_auto__';
const AUTO_MAX_EFFORTS = ['high', 'xhigh', 'max'];

// Preserve interactive UI state across 1.6s live polls so scrollbars & dropdowns never snap back
const openDetailKeys = new Set();
const touchedDetailKeys = new Set();
const scrollMemory = new Map();
const lastScrollTops = new WeakMap();
let followBottom = false;
let activeSelectEl = null;
let selectGraceUntil = 0;

rootEl.addEventListener?.('toggle', (e) => {
  updateScrollBottomButton();
  const det = e.target;
  if (det?.tagName !== 'DETAILS') return;
  const key = det.getAttribute('data-detail-key');
  if (!key) return;
  touchedDetailKeys.add(key);
  if (det.open) openDetailKeys.add(key);
  else openDetailKeys.delete(key);
}, true);

rootEl.addEventListener?.('pointerdown', (e) => {
  const sel = e.target?.closest?.('select');
  if (sel) {
    activeSelectEl = sel;
    selectGraceUntil = performance.now() + 250;
  }
}, true);
rootEl.addEventListener?.('focusin', (e) => {
  if (e.target?.tagName === 'SELECT') selectGraceUntil = performance.now() + 250;
}, true);
rootEl.addEventListener?.('change', (e) => {
  if (e.target?.tagName === 'SELECT') {
    activeSelectEl = null;
    selectGraceUntil = performance.now() + 150;
  }
}, true);
rootEl.addEventListener?.('focusout', (e) => {
  if (activeSelectEl === e.target) {
    activeSelectEl = null;
    selectGraceUntil = performance.now() + 150;
  }
}, true);

function isSelectBusyInside(el) {
  if (!el) return false;
  if (activeSelectEl && (el === activeSelectEl || el.contains?.(activeSelectEl))) return true;
  const act = document.activeElement;
  const focusInside = act && (el === act || el.contains?.(act));
  if (performance.now() < selectGraceUntil && focusInside) return true;
  try {
    return Boolean(el.matches?.('select:open') || el.querySelector('select:open'));
  } catch {
    return Boolean(focusInside && act.tagName === 'SELECT');
  }
}

function isDetailOpen(key, defaultOpen = false) {
  if (!key) return defaultOpen;
  if (touchedDetailKeys.has(key)) return openDetailKeys.has(key);
  return defaultOpen;
}

function pageScroller() {
  return document.scrollingElement || document.documentElement || document.body;
}

function isNearBottom(el, threshold = 36) {
  return (el?.scrollHeight ?? 0) - (el?.scrollTop ?? 0) - (el?.clientHeight ?? 0) <= threshold;
}

function isNearTop(el, threshold = 64) {
  return (el?.scrollTop ?? 0) <= threshold;
}

function primaryScrollBoxes() {
  const boxes = Array.from(document.querySelectorAll?.('[data-scroll-key^="reply-pre:"]') || []);
  if (activeTab === 'history' && !manualSelectedJobId) {
    const list = document.getElementById('hist-list-slot');
    if (list) boxes.push(list);
  }
  return boxes.filter((box) => box.clientHeight > 0);
}

function updateScrollBottomButton() {
  const topButton = document.getElementById('btn-scroll-top');
  const bottomButton = document.getElementById('btn-scroll-bottom');
  const boxes = primaryScrollBoxes();
  if (topButton) {
    topButton.hidden = isNearTop(pageScroller(), 64) && boxes.every((box) => isNearTop(box, 48));
  }
  if (bottomButton) {
    bottomButton.hidden = isNearBottom(pageScroller(), 64) && boxes.every((box) => isNearBottom(box, 48));
  }
}

function setScrollTop(el, top) {
  el.scrollTop = top;
  // Native scroll events arrive later, with the offset already clamped by layout.
  lastScrollTops.set(el, el.scrollTop);
}

function hasPendingScroll(el) {
  return lastScrollTops.has(el) && el.scrollTop !== lastScrollTops.get(el);
}

function rememberBoxScroll(box, pinnedBottom, manual = false) {
  const key = box.getAttribute('data-scroll-key');
  scrollMemory.set(key, {
    top: box.scrollTop, left: box.scrollLeft, pinnedBottom,
    // A reader can scroll up inside the reply while the page itself stays at the bottom.
    readingAbove: !pinnedBottom && (manual || scrollMemory.get(key)?.readingAbove === true),
  });
}

function recordManualScroll(target, scroller) {
  const atBottom = isNearBottom(scroller);
  if (target !== scroller) {
    rememberBoxScroll(target, isNearBottom(target, 24), true);
  } else if (atBottom && !followBottom) {
    for (const box of primaryScrollBoxes()) {
      const saved = scrollMemory.get(box.getAttribute('data-scroll-key'));
      if (saved) saved.readingAbove = false;
    }
  }
  followBottom = atBottom;
  lastScrollTops.set(target, target.scrollTop);
}

function handleScroll(event) {
  const scroller = pageScroller();
  const target = event.target?.getAttribute?.('data-scroll-key') ? event.target : scroller;
  if (target && target.scrollTop !== lastScrollTops.get(target)) {
    recordManualScroll(target, scroller);
  }
  updateScrollBottomButton();
}

function scrollToTop() {
  followBottom = false;
  const scroller = pageScroller();
  if (scroller) setScrollTop(scroller, 0);
  for (const box of primaryScrollBoxes()) {
    setScrollTop(box, 0);
    rememberBoxScroll(box, false, true);
  }
  updateScrollBottomButton();
}

function scrollToBottom() {
  followBottom = true;
  const scroller = pageScroller();
  if (scroller) setScrollTop(scroller, scroller.scrollHeight);
  for (const box of primaryScrollBoxes()) {
    setScrollTop(box, box.scrollHeight);
    rememberBoxScroll(box, true);
  }
  updateScrollBottomButton();
}

function keyedScrollBoxes(slotEl) {
  const boxes = Array.from(slotEl.querySelectorAll?.('[data-scroll-key]') || []);
  if (slotEl.getAttribute?.('data-scroll-key')) boxes.push(slotEl);
  return boxes;
}

function patchSlotHtml(slotEl, html, onBound, { preserveSelection = false } = {}) {
  if (!slotEl || isSelectBusyInside(slotEl)) return false;
  if (preserveSelection) {
    const selection = window.getSelection?.();
    if (selection && !selection.isCollapsed && selection.toString()
        && (slotEl.contains?.(selection.anchorNode) || slotEl.contains?.(selection.focusNode))) return false;
  }

  const scroller = pageScroller();
  const pageScrollTop = scroller?.scrollTop;
  // A poll can finish after a manual scroll but before its native event is delivered.
  if (hasPendingScroll(scroller)) recordManualScroll(scroller, scroller);
  const shouldStickPageBottom = followBottom ||
    (scroller && scroller.scrollHeight > scroller.clientHeight + 20 && isNearBottom(scroller));

  for (const box of keyedScrollBoxes(slotEl)) {
    const pinnedBottom = box.scrollHeight > box.clientHeight + 10 && isNearBottom(box, 24);
    rememberBoxScroll(box, pinnedBottom, hasPendingScroll(box));
  }

  const prevFocus = document.activeElement;
  const focusId = prevFocus && slotEl.contains?.(prevFocus) ? prevFocus.id : '';
  const selStart = focusId && typeof prevFocus.selectionStart === 'number' ? prevFocus.selectionStart : null;
  const selEnd = focusId && typeof prevFocus.selectionEnd === 'number' ? prevFocus.selectionEnd : null;

  slotEl.innerHTML = html;

  for (const det of slotEl.querySelectorAll?.('details[data-detail-key]') || []) {
    const dk = det.getAttribute('data-detail-key');
    if (dk && touchedDetailKeys.has(dk)) {
      det.open = openDetailKeys.has(dk);
    }
  }
  onBound?.();

  if (focusId) {
    const restored = slotEl.querySelector(`#${CSS.escape(focusId)}`);
    if (restored && typeof restored.focus === 'function') {
      restored.focus({ preventScroll: true });
      if (selStart !== null && selEnd !== null && typeof restored.setSelectionRange === 'function') {
        try { restored.setSelectionRange(selStart, selEnd); } catch {}
      }
    }
  }
  const primaryBoxes = shouldStickPageBottom ? primaryScrollBoxes() : [];
  for (const box of keyedScrollBoxes(slotEl)) {
    const saved = scrollMemory.get(box.getAttribute('data-scroll-key'));
    if (saved) box.scrollLeft = saved.left;
    if (saved?.pinnedBottom || (!saved?.readingAbove && primaryBoxes.includes(box))) {
      setScrollTop(box, box.scrollHeight);
    } else if (saved) {
      setScrollTop(box, saved.top);
    }
  }
  if (scroller) setScrollTop(scroller, shouldStickPageBottom ? scroller.scrollHeight : pageScrollTop);
  updateScrollBottomButton();
  return true;
}

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function isAgentAuto(value) {
  return value === AGENT_AUTO_VALUE;
}

function displayModel(value, fallback = '默认') {
  return isAgentAuto(value) ? 'Gemini 智能选择' : value || fallback;
}

function displayEffort(value, fallback = '默认') {
  return isAgentAuto(value) ? 'Gemini 智能调档' : value || fallback;
}

function selectionBadge(job) {
  if (job?.selectionSource === 'agent_auto') {
    const cappedFrom = job.autoSelected?.cappedFrom;
    const title = cappedFrom
      ? `Gemini 智能选型 · 档位已封顶：${cappedFrom} → ${job.reasoningEffort || '默认'}`
      : 'Gemini 智能选型';
    return `<span class="badge selection-badge auto" title="${esc(title)}">智选</span>`;
  }
  if (job?.selectionSource === 'user_forced') return '<span class="badge selection-badge forced" title="用户显式指定">指定</span>';
  return '';
}

function fmtDur(ms) {
  const s = Math.max(0, Number(ms || 0) / 1000);
  if (s < 60) return `${s.toFixed(1)}s`;
  const totalMin = Math.floor(s / 60);
  if (totalMin < 60) return `${totalMin}m ${Math.round(s % 60)}s`;
  const h = Math.floor(totalMin / 60);
  return `${h}h ${totalMin % 60}m`;
}

function fmtTokPerSec(value, precise = false) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '';
  return precise || n < 10 ? n.toFixed(1) : String(Math.round(n));
}

function jobSpeed(job) {
  return job?.speed || {};
}

const phaseZhMap = {
  starting: '准备中', connecting: '启动 CLI 握手中', starting_thread: '创建会话中',
  resuming_thread: '恢复会话中', running_turn: '启动任务中', streaming: '实时输出',
  thinking: '思考推理中', running_tool: '调用工具中', running_command: '运行命令中',
  editing_files: '修改文件中', responding: '生成回复中', finalizing: '收尾统计中',
  cancelling: '正在中止',
};
const jobStatuses = {
  running: ['执行中', 'run'], completed: ['已完成', 'ok'], cancelled: ['已中止', ''],
  failed: ['失败', 'fail'], interrupted: ['已中断', 'warn'],
};

function phaseLabel(job) {
  return phaseZhMap[job.phase] || jobStatuses[job.phase]?.[0] || job.phase || jobStatuses[job.status]?.[0] || '';
}

function tokenUsageSummary(tu) {
  const inputTokens = Math.max(0, Number(tu?.inputTokens) || 0);
  const outputTokens = Math.max(0, Number(tu?.outputTokens) || 0);
  const cachedInputTokens = Math.max(0, Number(tu?.cachedInputTokens) || 0);
  const cacheWriteTokens = Math.max(0, Number(tu?.cacheWriteTokens) || 0);
  const summedTotal = inputTokens + cachedInputTokens + cacheWriteTokens + outputTokens;
  const providedTotal = Number(tu?.totalTokens);
  const totalTokens = Number.isFinite(providedTotal) && providedTotal > 0 ? providedTotal : summedTotal;
  const inputIncludesCache = cachedInputTokens > 0 && inputTokens >= cachedInputTokens && totalTokens > 0
    && Math.abs(inputTokens + outputTokens - totalTokens)
      < Math.abs(inputTokens + cachedInputTokens + cacheWriteTokens + outputTokens - totalTokens);
  const totalInputTokens = inputIncludesCache ? inputTokens : inputTokens + cachedInputTokens + cacheWriteTokens;
  const uncachedInputTokens = inputIncludesCache ? Math.max(0, inputTokens - cachedInputTokens) : inputTokens;
  const cacheHitPercent = totalInputTokens > 0
    ? Math.min(100, Math.max(0, cachedInputTokens / totalInputTokens * 100))
    : 0;
  return { inputTokens, outputTokens, cachedInputTokens, cacheWriteTokens, totalTokens, totalInputTokens, uncachedInputTokens, cacheHitPercent };
}

function fmtCachePercent(value) {
  const pct = Number(value);
  if (!Number.isFinite(pct) || pct <= 0) return '0%';
  if (pct >= 100) return '100%';
  if (pct < 0.1) return '<0.1%';
  return `${Number(pct.toFixed(1))}%`;
}

function showToast(msg) {
  const box = document.getElementById('toast-box');
  if (!box) return;
  box.textContent = msg;
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    box.hidden = true;
  }, 3000);
}

async function api(path, { method = 'GET', body } = {}) {
  const sidecar = window.sidecar;
  const fetchFn = sidecar?.fetch ? sidecar.fetch.bind(sidecar) : window.fetch.bind(window);
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetchFn(path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.ok === false) {
    const err = new Error(data?.error || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

async function updateAccessApi(accessPayload) {
  try {
    return await api('/api/access', { method: 'POST', body: accessPayload });
  } catch (err) {
    if (err?.status === 404 || /404|not found/i.test(String(err?.message || ''))) {
      return api('/api/settings', { method: 'POST', body: { access: accessPayload } });
    }
    throw err;
  }
}

async function updateCapsuleVisibilityApi(visibilityPayload) {
  try {
    return await api('/api/capsule-visibility', { method: 'POST', body: visibilityPayload });
  } catch (err) {
    if (err?.status === 404 || /404|not found/i.test(String(err?.message || ''))) {
      return api('/api/settings', { method: 'POST', body: { capsuleVisibility: visibilityPayload } });
    }
    throw err;
  }
}

async function copyText(text) {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(String(text || ''));
    showToast('已复制到剪贴板');
  } catch {
    showToast('复制失败，请手动选中复制');
  }
}

function parseColorLum(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (s.startsWith('#')) {
    let hex = s.slice(1);
    if (hex.length === 3) hex = hex.split('').map((c) => c + c).join('');
    if (hex.length >= 6) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      if (!Number.isNaN(r + g + b)) return 0.299 * r + 0.587 * g + 0.114 * b;
    }
  }
  const m = s.match(/rgba?\((\d+)[,\s]+(\d+)[,\s]+(\d+)/);
  if (m) return 0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3]);
  return null;
}

function resolveThemeMode() {
  const pref = state?.settings?.uiTheme || 'auto';
  if (pref === 'dark' || pref === 'light') return pref;
  try {
    const scheme = String(document.documentElement.style.getPropertyValue('color-scheme') || '').toLowerCase();
    if (scheme.includes('light')) return 'light';
    if (scheme.includes('dark')) return 'dark';
    const hostBg = getComputedStyle(document.documentElement).getPropertyValue('--background');
    const lum = parseColorLum(hostBg);
    if (lum !== null) return lum > 140 ? 'light' : 'dark';
    if (window.matchMedia?.('(prefers-color-scheme: light)').matches) return 'light';
  } catch {}
  return 'dark';
}

function applyTheme() {
  const mode = resolveThemeMode();
  const pref = state?.settings?.uiTheme === 'dark' || state?.settings?.uiTheme === 'light'
    ? state.settings.uiTheme : 'auto';
  document.documentElement?.setAttribute?.('data-cb-theme', mode);
  document.documentElement?.setAttribute?.('data-cb-theme-pref', pref);
  if (document.body?.style) {
    document.body.style.background = 'var(--cb-bg)';
    document.body.style.color = 'var(--cb-text)';
  }
}

window.addEventListener?.('message', (event) => {
  if (event.data?.type === 'theme-change') {
    setTimeout(applyTheme, 0);
  }
});
window.matchMedia?.('(prefers-color-scheme: light)')?.addEventListener?.('change', applyTheme);

function closeMoreMenus(exceptEl = null) {
  for (const menu of document.querySelectorAll?.('details.more-menu') || []) {
    if (menu === exceptEl || !menu.open) continue;
    menu.open = false;
    const key = menu.getAttribute?.('data-detail-key');
    if (key) openDetailKeys.delete(key);
  }
}
rootEl.addEventListener?.('pointerdown', (e) => {
  const insideMenu = e.target?.closest?.('details.more-menu');
  closeMoreMenus(insideMenu || null);
});
window.addEventListener?.('keydown', (e) => {
  if (e.key === 'Escape') closeMoreMenus();
});

function mountShell() {
  applyTheme();
  rootEl.innerHTML = `
    <header class="topbar">
      <div class="brand">
        <img src="/logo.svg" width="22" height="22" alt="StepFun" style="flex-shrink:0;background:transparent;border:none;" />
        <button type="button" class="conn-bolt-btn" id="btn-test-conn" title="测试 StepCode CLI 与 API 连接" aria-label="测试连接" aria-busy="false">
          <svg viewBox="0 0 16 16" width="13" height="13" fill="currentColor" aria-hidden="true">
            <path d="M9.2 1.2L3.3 8.9h4.1l-.6 5.9 5.9-7.7H8.6l.6-5.9z"/>
          </svg>
        </button>
        <div class="brand-text">
          <h1>StepCode Bridge</h1>
          <div class="sub" id="top-sub">正在连接本地 StepCode RPC...</div>
        </div>
      </div>
      <div class="topbar-actions">
        <button type="button" class="btn btn-ghost" id="btn-refresh-top">刷新</button>
        <nav class="tabs" id="tab-nav" role="tablist" aria-label="面板视图">
          <button type="button" role="tab" aria-selected="true" class="tab-btn active" data-tab="monitor">实时监控</button>
          <button type="button" role="tab" aria-selected="false" class="tab-btn" data-tab="history">调用记录</button>
          <button type="button" role="tab" aria-selected="false" class="tab-btn" data-tab="settings">模型设置</button>
        </nav>
      </div>
    </header>
    <section class="access-banner" id="access-banner"></section>
    <main id="tab-content"></main>
    <div class="scroll-fab-stack">
      <button type="button" class="scroll-top-fab" id="btn-scroll-top" hidden aria-label="一键回到顶部" title="一键回到面板最顶部">↑</button>
      <button type="button" class="scroll-bottom-fab" id="btn-scroll-bottom" hidden aria-label="一键下滑到底" title="一键下滑到最底部查看最新进度与回复">↓</button>
    </div>
    <div class="toast" id="toast-box" role="status" hidden></div>
  `;

  updateAccessBanner();
  document.getElementById('btn-scroll-top')?.addEventListener?.('click', scrollToTop);
  document.getElementById('btn-scroll-bottom')?.addEventListener?.('click', scrollToBottom);
  window.addEventListener?.('scroll', handleScroll, { passive: true });
  window.addEventListener?.('resize', updateScrollBottomButton, { passive: true });
  rootEl.addEventListener?.('scroll', handleScroll, { capture: true, passive: true });
  updateScrollBottomButton();

  document.getElementById('tab-nav')?.addEventListener('click', (e) => {
    const btn = e.target.closest?.('[data-tab]');
    if (btn) switchTab(btn.getAttribute('data-tab'));
  });

  document.getElementById('btn-test-conn')?.addEventListener('click', testPanelConnection);
  document.getElementById('btn-refresh-top')?.addEventListener('click', refreshPanelQuota);
}

async function testPanelConnection(event) {
  const button = event.currentTarget;
  if (button.disabled) return;
  const cid = getCurrentConvId();
  const requestedProvider = currentQuotaProvider();
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  button.classList.remove('is-ok', 'is-warn', 'is-err');
  button.classList.add('is-testing');
  try {
    const result = await api('/api/test-connection', { method: 'POST', body: { conversationId: cid || undefined } });
    if (result.ok !== true) throw new Error(result.error || '连接测试未返回结果。');
    const warming = result.rpcStatus === 'warming' || result.rpcConnected === false;
    const provider = result.provider || result.quota?.provider || requestedProvider;
    const isCurrent = () => cid === getCurrentConvId() && isCurrentQuotaProvider(provider);
    if (isCurrent()) {
      if (result.quota) state.quota = result.quota;
      if (warming || result.rpcConnected === true) state.diagnostics = { ...state.diagnostics, connected: !warming };
      updateTopSub();
      renderActiveTab();
    }
    await pollState(true);
    if (isCurrent()) {
      const apiStatus = result.modelListed === null ? '费用接口探测' : 'API 探测';
      const latency = result.apiLatencyMs != null ? `${result.apiLatencyMs}ms` : '耗时未知';
      const quota = result.quota;
      const quotaStatus = quota?.unlimited ? '额度无限' : quota?.available || result.quotaStatus === 'ok'
        ? quota?.primary?.remainingPercent != null ? `额度余 ${quota.primary.remainingPercent}%` : '额度可查询'
        : quota?.error || result.quotaStatus === 'error' ? '额度查询失败' : '额度未返回';
      const rpcStatus = warming ? result.rpcStatus === 'warming' ? 'RPC 预热中' : 'RPC 待唤醒' : 'RPC 已就绪';
      const detail = `${apiStatus} ${latency} · ${quotaStatus} · ${rpcStatus}`;
      button.classList.add(warming ? 'is-warn' : 'is-ok');
      button.setAttribute('title', detail);
      showToast(`⚡ ${warming ? detail : result.message || '连接正常'}`);
    }
  } catch (err) {
    if (cid === getCurrentConvId() && isCurrentQuotaProvider(requestedProvider)) {
      button.classList.add('is-err');
      button.setAttribute('title', `连接失败：${err.message}`);
      showToast(`⚡ 连接失败：${err.message}`);
    }
  } finally {
    button.classList.remove('is-testing');
    button.setAttribute('aria-busy', 'false');
    button.disabled = false;
  }
}

function switchTab(tab) {
  const changed = tab !== activeTab;
  if (changed) {
    followBottom = false;
    lastScrollTops.delete(pageScroller());
  }
  activeTab = tab;
  for (const btn of document.querySelectorAll?.('.tab-btn') || []) {
    const selected = btn.getAttribute('data-tab') === tab;
    btn.classList.toggle('active', selected);
    btn.setAttribute('aria-selected', String(selected));
    if (selected) {
      try { btn.scrollIntoView?.({ block: 'nearest', inline: 'nearest', container: 'nearest' }); }
      catch { btn.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }); }
    }
  }
  lastDynamicSig = '';
  renderActiveTab(true);
  updateScrollBottomButton();
  if (changed) void pollState(true);
}

function currentAccess(cid) {
  if (!cid) {
    return state.pendingNewConversationAccess
      ?? (state.stepcodeAccess?.conversationId == null ? state.stepcodeAccess?.enabled : undefined)
      ?? state.settings?.defaultStepCodeEnabled;
  }
  if (state.stepcodeAccess?.conversationId === cid) return state.stepcodeAccess.enabled;
  return state.conversationStates?.[cid]?.enabled ?? state.settings?.defaultStepCodeEnabled;
}

function isGlobalOverlayEnabled(s = state.settings) {
  return Boolean(s?.enableWindowOverlay !== false && s?.capsuleDockMode !== 'sidebar');
}

function isCapsuleVisible(cid = getCurrentConvId()) {
  if (!isGlobalOverlayEnabled()) return false;
  if (!cid) return true;
  const conv = state.conversationId === cid ? state.conversationState : null;
  const summary = state.conversationStates?.[cid];
  return !Boolean(conv?.capsuleHidden ?? summary?.capsuleHidden);
}

function applyConfigResponse(res, cid) {
  if (cid !== getCurrentConvId()) return false;
  if (res.conversationState && state.conversationState?.conversationId === cid &&
      res.conversationState.updatedAt < state.conversationState.updatedAt) return false;
  const previousProvider = currentQuotaProvider();
  currentPoll = null; // Discard snapshots started before the write was acknowledged.
  for (const key of ['settings', 'conversationStates', 'conversationState', 'stepcodeAccess', 'pendingNewConversationAccess', 'effectiveDefaults', 'configDefaults']) {
    if (res[key] !== undefined) state[key] = res[key];
  }
  if (res.settings !== undefined || res.stepcodeAccess !== undefined || res.pendingNewConversationAccess !== undefined) updateAccessBanner();
  const provider = currentQuotaProvider();
  if (previousProvider && provider && previousProvider !== provider) {
    state.quota = { available: false, pending: true, provider };
    state.providerConfig = null;
    const connectionButton = document.getElementById('btn-test-conn');
    connectionButton?.classList.remove('is-ok', 'is-warn', 'is-err');
    connectionButton?.setAttribute('title', '测试 StepCode CLI 与 API 连接');
    void pollState(true);
  }
  return true;
}

function updateAccessBanner() {
  const el = document.getElementById('access-banner');
  if (!el) return;
  const cid = getCurrentConvId();
  const isOn = Boolean(currentAccess(cid));
  const capsuleVisible = isCapsuleVisible();
  const sig = `${isOn ? '1' : '0'}|${cid}|${capsuleVisible ? '1' : '0'}`;
  if (sig === lastAccessSig && el.firstChild) return;
  lastAccessSig = sig;
  el.className = `access-banner ${isOn ? 'is-on' : 'is-off'}`;
  el.innerHTML = `
    <div class="access-context">
      <span class="access-dot" aria-hidden="true"></span>
      <span>${cid ? '当前对话调用' : '新建对话（发送后生效）'}</span>
      ${cid ? `<code>#${esc(cid.slice(0, 8))}</code>` : ''}
    </div>
    <div class="access-actions">
      <button type="button" class="btn btn-ghost" id="btn-toggle-capsule" title="${capsuleVisible ? '隐藏当前对话的悬浮胶囊（其他对话不受影响）' : '恢复显示当前对话的悬浮胶囊'}">${capsuleVisible ? '隐藏胶囊' : '显示胶囊'}</button>
      <button type="button" class="switch-btn ${isOn ? 'is-on' : 'is-off'}" id="btn-toggle-stepcode" role="switch" aria-checked="${isOn}">${isOn ? '已开启' : '已关闭'}</button>
    </div>
  `;
  document.getElementById('btn-toggle-capsule')?.addEventListener('click', async () => {
    const target = getCurrentConvId();
    const capsuleVisible = isCapsuleVisible(target);
    try {
      const res = await updateCapsuleVisibilityApi({ conversationId: target || undefined, visible: !capsuleVisible });
      if (target) {
        if (!applyConfigResponse(res, target)) return;
      } else {
        for (const key of ['settings', 'conversationState', 'conversationStates']) {
          if (res[key] !== undefined) state[key] = res[key];
        }
      }
      updateAccessBanner();
      renderActiveTab(true);
      showToast(capsuleVisible
        ? '已隐藏当前对话的悬浮胶囊（其他对话不受影响，可随时点“显示胶囊”恢复）'
        : '已恢复显示当前对话的悬浮胶囊');
    } catch (err) {
      showToast(`胶囊显隐切换失败: ${err.message}`);
    }
  });
  document.getElementById('btn-toggle-stepcode')?.addEventListener('click', async () => {
    const target = getCurrentConvId();
    const nextEnabled = !currentAccess(target);
    try {
      const res = await updateAccessApi(target
        ? { conversationId: target, enabled: nextEnabled }
        : { pendingNewConversation: true, enabled: nextEnabled });
      if (!applyConfigResponse(res, target)) return;
      updateAccessBanner();
      updateTopSub();
      showToast(target
        ? nextEnabled ? '当前对话已允许调用 StepCode' : '已关闭：当前对话已禁止调用 StepCode'
        : nextEnabled ? '已为新建对话预开启 StepCode，发送首条消息后生效' : '已取消新建对话的 StepCode 预开启');
    } catch (err) {
      showToast(`开关切换失败: ${err.message}`);
    }
  });
}

function updateTopSub() {
  const el = document.getElementById('top-sub');
  if (!el) return;
  if (pollFailures >= 2) {
    el.classList.add('is-offline');
    el.textContent = '连接已断开 · 正在重连（数据可能已过期）';
    return;
  }
  el.classList.remove('is-offline');
  const cid = getCurrentConvId();
  const activeJobs = cid && cid === state.conversationId ? state.conversationActiveJobs || [] : [];
  const activeCount = activeJobs.length;
  const liveTokPerSec = Math.max(0, ...activeJobs.map((job) => Number(jobSpeed(job).liveTokPerSec) || 0));
  const connected = state.diagnostics?.connected ? 'RPC 已连接' : '待唤醒';
  const runText = activeCount > 0
    ? `运行中 ${activeCount} 项${liveTokPerSec > 0 ? ` · ⚡ ${fmtTokPerSec(liveTokPerSec)} tok/s` : ''}`
    : '空闲';
  el.textContent = `${connected} · ${runText}`;
}

const sandboxChoices = [
  ['read-only', '只读'],
  ['workspace-write', '工作区读写'],
  ['danger-full-access', '完全放行'],
];
const sandboxTitles = {
  'read-only': 'StepCode read-only：只读检查，不修改文件',
  'workspace-write': 'StepCode full-access：允许写入当前工作区',
  'danger-full-access': 'StepCode full-access：完全放行文件与命令权限',
};

function modelValue(m) {
  return m.fullId || (m.provider && m.id ? `${m.provider}/${m.id}` : m.id);
}

function matchesModel(m, selected) {
  return Boolean(selected && (modelValue(m) === selected
    || (m.id === selected && (!m.provider || m.provider === state.configDefaults?.defaultProvider))));
}

function modelOptions(selected) {
  const models = [...(state.models || [])];
  if (selected && !isAgentAuto(selected) && !models.some((m) => matchesModel(m, selected))) models.push({ id: selected });
  return models.map((m) => {
    const value = modelValue(m);
    const label = m.provider && m.provider !== state.configDefaults?.defaultProvider ? value : m.displayName || m.id;
    return `<option value="${esc(value)}" ${matchesModel(m, selected) ? 'selected' : ''}>${esc(label)}${m.contextWindow ? ` (${Math.round(m.contextWindow / 1000)}k)` : ''}</option>`;
  }).join('');
}

function effortOptions(model, selected) {
  const meta = state.models?.find((m) => matchesModel(m, model));
  const levels = meta?.supportedReasoningEfforts || ['off','minimal','low','medium','high','xhigh','max'];
  return [...levels].reverse().map((level) =>
    `<option value="${esc(level)}" ${level === selected ? 'selected' : ''}>${esc(level)}${meta?.defaultReasoningEffort === level ? ' (模型默认)' : ''}</option>`).join('');
}

function panelConfig(cid) {
  if (cid) return state.conversationState?.conversationId === cid ? state.conversationState : state.conversationStates?.[cid] || {};
  const s = state.settings || {};
  return { model: s.defaultModel, reasoningEffort: s.defaultReasoningEffort, autoMaxReasoningEffort: s.autoMaxReasoningEffort, sandbox: s.defaultSandbox, uiLockOverride: s.defaultUiLockOverride };
}

function renderControlBarHtml() {
  const cid = getCurrentConvId();
  const settings = state.settings || {};
  const conv = panelConfig(cid);
  const eff = conv.effectiveDefaults || (cid === state.conversationId ? state.effectiveDefaults : {}) || {};
  const defaultModel = (cid && settings.defaultModel) || state.configDefaults?.model || 'auto';
  const defaultEffort = (cid && settings.defaultReasoningEffort) || state.configDefaults?.defaultThinkingLevel || 'auto';
  const defaultModelLabel = displayModel(defaultModel, 'auto');
  const defaultEffortLabel = displayEffort(defaultEffort, 'auto');
  const sandbox = conv.sandbox || eff.sandbox || settings.defaultSandbox || 'workspace-write';
  const locked = (typeof conv.uiLockOverride === 'boolean' ? conv.uiLockOverride : settings.defaultUiLockOverride) !== false;
  const autoModel = isAgentAuto(conv.model);
  const autoEffort = isAgentAuto(conv.reasoningEffort);
  const allAuto = autoModel && autoEffort;
  const maxAutoEffort = AUTO_MAX_EFFORTS.includes(conv.autoMaxReasoningEffort)
    ? conv.autoMaxReasoningEffort
    : eff.maxAutoReasoningEffort || settings.autoMaxReasoningEffort || 'max';

  return `
    <section class="card workbench">
      <div class="card-head workbench-head">
        <span class="card-title">当前对话工作台</span>
        <div class="workbench-actions">
          <button type="button" class="btn ${allAuto ? 'btn-ghost' : 'btn-primary'}" id="wb-quick-auto" title="${allAuto ? '点击切回固定模型与档位' : '模型与档位都交给 Gemini 按任务选择'}">${allAuto ? '已开启智能选型' : '一键智能选型'}</button>
          <details class="more-menu" data-detail-key="wb-more-menu" ${isDetailOpen('wb-more-menu') ? 'open' : ''}>
            <summary class="btn btn-ghost" aria-label="更多配置">更多 ▾</summary>
            <div class="more-menu-panel">
              <label class="more-menu-check"><input type="checkbox" id="wb-chk-lock" ${locked ? 'checked' : ''} />UI 选择优先覆盖</label>
              ${cid ? '<button type="button" class="btn btn-ghost" id="wb-set-default">设为新对话默认</button>' : ''}
              <button type="button" class="btn btn-ghost" id="wb-sync-toml">同步到 config.toml</button>
            </div>
          </details>
        </div>
      </div>
      <div class="workbench-grid">
        <label class="field"><span class="muted">当前模型</span>
          <select id="wb-model-sel">
            <option value="">默认 (${esc(defaultModelLabel)})</option>
            <option value="${AGENT_AUTO_VALUE}" ${autoModel ? 'selected' : ''}>由 Gemini 智能选择（按任务匹配模型）</option>
            ${modelOptions(conv.model)}
          </select>
        </label>
        <label class="field"><span class="muted">思考档位</span>
          <select id="wb-effort-sel">
            <option value="">默认 (${esc(defaultEffortLabel)})</option>
            <option value="${AGENT_AUTO_VALUE}" ${autoEffort ? 'selected' : ''}>由 Gemini 智能选择（按难度调档 · 甜点 high）</option>
            ${effortOptions(conv.model || defaultModel, conv.reasoningEffort)}
          </select>
        </label>
      </div>
      ${autoEffort ? `
        <div class="auto-cap-row">
          <span class="muted">智能调档上限</span>
          <div class="segmented" id="wb-auto-max-chips" role="group" aria-label="智能调档上限">
            ${AUTO_MAX_EFFORTS.map((level) => `<button type="button" class="${maxAutoEffort === level ? 'active' : ''}" data-auto-max="${level}" aria-pressed="${maxAutoEffort === level}" title="Gemini 智能调档不超过 ${level}">${level}</button>`).join('')}
          </div>
        </div>` : ''}
      <div class="workbench-foot">
        <div class="segmented sandbox-segmented" id="wb-sandbox-chips" role="group" aria-label="StepCode 沙盒权限">
          ${sandboxChoices.map(([sb, lbl]) => `<button type="button" class="${sandbox === sb ? 'active' : ''}" data-sandbox="${sb}" aria-pressed="${sandbox === sb}" title="${esc(sandboxTitles[sb])}">${lbl}</button>`).join('')}
          ${cid && conv.sandbox ? '<button type="button" data-sandbox="" title="移除当前对话覆盖，跟随新对话默认沙盒">重置</button>' : ''}
        </div>
        <div class="workbench-effective">当前生效：<strong>${esc(displayModel(eff.model, defaultModelLabel))}</strong> / <strong>${esc(displayEffort(eff.reasoningEffort, defaultEffortLabel))}</strong></div>
        <div class="quota-actions">
          <span class="muted">${renderQuotaInlineHtml()}</span>
          <button type="button" class="btn btn-ghost inline-action" id="wb-refresh-quota" title="立即刷新剩余额度">↻ 刷新额度</button>
        </div>
      </div>
    </section>
  `;
}

function currentQuotaProvider() {
  return state.effectiveDefaults?.provider || state.providerConfig?.provider;
}

function isCurrentQuotaProvider(provider) {
  const current = currentQuotaProvider();
  return !current || !provider || provider === current;
}

function panelQuota() {
  return isCurrentQuotaProvider(state.quota?.provider) ? state.quota : { available: false, pending: true };
}

function renderQuotaInlineHtml() {
  const q = panelQuota();
  if (!q?.available) return q?.pending ? '正在查询额度' : '暂无费用额度';
  if (q.unlimited) return 'Unlimited';
  const percent = q.primary?.remainingPercent;
  const balance = Number.isFinite(q.remaining) ? esc(money(q.remaining, q.currency || 'CNY')) : '';
  const summary = [percent != null ? `余 ${Number(percent)}%` : '', balance].filter(Boolean).join(' · ') || '暂无费用额度';
  const level = quotaLevel(q);
  return level ? `<span class="quota-inline ${level}">${summary}</span>` : summary;
}

function quotaLevel(quota) {
  const percent = quota?.primary?.remainingPercent;
  if (!quota?.available || quota.unlimited || percent == null || !Number.isFinite(Number(percent))) return '';
  return Number(percent) <= QUOTA_ERR_PERCENT ? 'err' : Number(percent) <= QUOTA_WARN_PERCENT ? 'warn' : '';
}

function money(value, currency, maximumFractionDigits = 4) {
  try { return new Intl.NumberFormat('zh-CN', { style: 'currency', currency, maximumFractionDigits }).format(value); }
  catch { return `${Number(value)} ${String(currency)}`; }
}

function updateQuotaRefreshButtons() {
  for (const id of ['wb-refresh-quota', 'refresh-quota', 'btn-refresh-top']) {
    const button = document.getElementById(id);
    if (!button) continue;
    button.disabled = refreshingQuota;
    if (id === 'wb-refresh-quota') button.textContent = refreshingQuota ? '刷新中…' : '↻ 刷新额度';
  }
}

async function refreshPanelQuota(event) {
  if (refreshingQuota) return;
  const cid = getCurrentConvId();
  const requestedProvider = currentQuotaProvider();
  const fromHeader = event.currentTarget.id === 'btn-refresh-top';
  refreshingQuota = true;
  updateQuotaRefreshButtons();
  try {
    const result = await api('/api/refresh', { method: 'POST', body: { conversationId: cid || undefined } });
    const provider = result.quota?.provider || result.providerConfig?.provider || requestedProvider;
    const isCurrent = () => cid === getCurrentConvId() && isCurrentQuotaProvider(provider);
    if (isCurrent() && result.quota) {
      state.quota = result.quota;
      renderActiveTab();
    }
    await pollState(true);
    if (!isCurrent()) return;
    if (result.quota?.error) showToast(result.quota.error);
    else if (!fromHeader && !result.quota?.available) showToast('当前费用端点未提供额度');
    else showToast(fromHeader ? '已更新模型、思考档位与额度' : '已刷新最新费用额度');
  } catch (err) {
    if (cid === getCurrentConvId() && isCurrentQuotaProvider(requestedProvider)) showToast(`刷新失败：${err.message}`);
  } finally {
    refreshingQuota = false;
    updateQuotaRefreshButtons();
  }
}

function renderQuotaCardHtml() {
  const q = panelQuota() || {};
  const rem = Number(q.primary?.remainingPercent) || 0;
  const level = quotaLevel(q);
  const quotaCachePercent = q.cacheReadTokens != null && Number(q.totalTokens) > 0
    ? fmtCachePercent(Number(q.cacheReadTokens) / Number(q.totalTokens) * 100)
    : '';
  const stats = [
    ['调用', q.totalCalls, ''], ['Tokens', q.totalTokens, ''], ['推理 Tokens', q.reasoningTokens, ''],
    ['缓存读取', q.cacheReadTokens, quotaCachePercent ? ` (${esc(quotaCachePercent)})` : ''],
  ];
  return `<section class="card">
    <div class="card-head"><span class="card-title">费用与额度</span><button class="btn" type="button" id="refresh-quota">刷新额度</button></div>
    ${q.available ? `<div class="quota-balance ${level}"><strong>${q.unlimited ? 'Unlimited' : q.primary?.remainingPercent == null ? '暂无' : rem + '%'}</strong>
      <span>${q.unlimited ? '已用 ' + esc(money(q.used, q.currency)) : esc(money(q.remaining, q.currency)) + ' / ' + esc(money(q.total, q.currency))}</span></div>
      ${q.primary?.remainingPercent != null ? `<div class="q-bar"><div class="q-fill${level ? ` ${level}` : ''}" style="width:${Math.min(100, Math.max(0, rem))}%"></div></div>` : ''}
      <div class="quota-stats">${stats.filter(([,v]) => v != null).map(([label,v,suffix]) => `<span>${label} <b>${Number(v).toLocaleString('zh-CN')}</b>${suffix}</span>`).join('')}</div>
      ${q.poolName ? `<div class="muted">${esc(q.poolName)} · ${esc(q.periodKey || 'total')}</div>` : ''}` :
      `<div class="muted">${esc(q.error || (q.pending ? '正在查询费用端点…' : '当前费用端点未提供额度。'))}</div>`}
  </section>`;
}

function parseHttpEndpoint(value) {
  try {
    const url = new URL(String(value || '').trim());
    const sensitive = [...url.searchParams.keys()].some((key) => /^(?:api[_-]?key|authorization|key|username|email|access[_-]?token|refresh[_-]?token|token|secret|password)$/i.test(key));
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.hash && !sensitive) return url;
  } catch {}
  return null;
}

function providerEndpointPreview(baseUrl, costApiUrl) {
  const base = parseHttpEndpoint(baseUrl);
  let path = base?.pathname.replace(/\/+$/, '') || '';
  while (/\/(?:chat\/completions|responses|models)$/i.test(path)) {
    path = path.replace(/\/(?:chat\/completions|responses|models)$/i, '').replace(/\/+$/, '');
  }
  const customCost = String(costApiUrl || '').trim();
  const cost = customCost ? parseHttpEndpoint(customCost) : base && new URL('/desk/v2/open/cost', base.origin);
  return {
    base: base ? `${base.origin}${path}${base.search}` : '等待有效的 API 地址',
    models: base ? `${base.origin}${path}/models${base.search}` : '等待有效的 API 地址',
    cost: cost?.href || '等待有效的费用地址',
    warning: base && cost && base.origin !== cost.origin
      ? `费用端点与 API 地址异源。API Key 将发送至 ${cost.origin}。` : '',
  };
}

function renderProviderCard() {
  const p = state.providerConfig || state.effectiveDefaults || {};
  const preview = providerEndpointPreview(p.baseUrl, p.costApiUrl);
  return `<details class="card" id="provider-card" data-detail-key="provider-config" ${isDetailOpen('provider-config') ? 'open' : ''}>
    <summary class="card-title">API 与端点配置</summary>
    <form id="provider-form" class="provider-form" autocomplete="off">
      <div class="grid-2"><label>Provider<input id="provider-name" name="provider" required type="text" value="${esc(p.provider || 'stepfun')}" /></label>
      <label>模型 ID<input id="provider-model" name="modelId" required type="text" value="${esc(p.modelId || 'step-5')}" /></label></div>
      <label>API 地址<input id="provider-base-url" type="url" name="baseUrl" required value="${esc(p.baseUrl || '')}" /></label>
      ${p.baseUrlError ? `<div class="inline-warning">${esc(p.baseUrlError)}</div>` : ''}
      <label>API 密钥<input id="provider-key" type="password" name="apiKey" autocomplete="new-password" placeholder="${esc(p.maskedApiKey || '尚未设置')}" /></label>
      <span class="muted">留空保留现有密钥。</span>
      <label>费用端点（可选）<input id="provider-cost-url" type="url" name="costApiUrl" value="${esc(p.costApiUrl || '')}" placeholder="默认同源 /desk/v2/open/cost" /></label>
      ${p.costApiUrlError ? `<div class="inline-warning">${esc(p.costApiUrlError)}</div>` : ''}
      <div class="provider-endpoints muted">
        <span>API Base URL <code id="provider-base-preview">${esc(preview.base)}</code></span>
        <span>模型探测地址 <code id="provider-models-preview">${esc(preview.models)}</code></span>
        <span>费用请求地址 <code id="provider-cost-preview">${esc(preview.cost)}</code></span>
      </div>
      <div class="inline-warning" id="provider-origin-warning" role="status" ${preview.warning ? '' : 'hidden'}>${esc(preview.warning)}</div>
      <label class="provider-toggle"><input id="provider-set-default" name="setAsDefault" type="checkbox" checked />同时设为 StepCode CLI 全局默认模型</label>
      <button class="btn btn-primary" id="provider-save" type="submit">保存 API 配置</button>
    </form></details>`;
}

function bindProviderForm() {
  const baseInput = document.getElementById('provider-base-url');
  const costInput = document.getElementById('provider-cost-url');
  const updatePreview = () => {
    const preview = providerEndpointPreview(baseInput?.value, costInput?.value);
    document.getElementById('provider-base-preview').textContent = preview.base;
    document.getElementById('provider-models-preview').textContent = preview.models;
    document.getElementById('provider-cost-preview').textContent = preview.cost;
    const warning = document.getElementById('provider-origin-warning');
    warning.textContent = preview.warning;
    warning.hidden = !preview.warning;
  };
  baseInput?.addEventListener('input', updatePreview);
  costInput?.addEventListener('input', updatePreview);
  document.getElementById('provider-form')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const submit = document.getElementById('provider-save');
    if (submit.disabled) return;
    const key = document.getElementById('provider-key');
    const data = {
      provider: document.getElementById('provider-name')?.value?.trim(),
      modelId: document.getElementById('provider-model')?.value?.trim(),
      baseUrl: baseInput?.value?.trim(),
      costApiUrl: costInput?.value?.trim() || '',
      setAsDefault: document.getElementById('provider-set-default')?.checked !== false,
    };
    if (!parseHttpEndpoint(data.baseUrl) || (data.costApiUrl && !parseHttpEndpoint(data.costApiUrl))) {
      showToast('请输入有效的 HTTP(S) 端点地址，凭据请填在密钥字段。');
      return;
    }
    if (key?.value?.trim()) data.apiKey = key.value.trim();
    submit.disabled = true;
    try {
      await api('/api/provider-config', { method: 'POST', body: data });
      if (key) key.value = '';
      await pollState(true);
      showToast(data.setAsDefault ? '端点已保存，已更新 CLI 全局默认模型。' : '端点已保存。');
    } catch (err) { showToast(err.message); }
    finally { submit.disabled = false; }
  });
}

function compactTokens(value) {
  if (value >= 1_000_000) return `${Number((value / 1_000_000).toFixed(1))}M`;
  if (value >= 1000) return `${Number((value / 1000).toFixed(1))}k`;
  return value.toLocaleString('zh-CN');
}

function renderContextUsage(context) {
  if (context?.tokens == null || context.contextWindow == null) return '';
  const tokens = Number(context.tokens);
  const size = Number(context.contextWindow);
  if (!Number.isFinite(tokens) || tokens < 0 || !Number.isFinite(size) || size <= 0) return '';
  const measured = Number(context.percent);
  const percent = context.percent != null && Number.isFinite(measured) && measured >= 0 ? measured : tokens / size * 100;
  const label = `上下文 ${compactTokens(tokens)} / ${compactTokens(size)} (${Number(percent.toFixed(1))}%)`;
  const level = percent >= 85 ? 'err' : percent >= 70 ? 'warn' : '';
  const progress = Math.min(percent, 100);
  return `<div class="context-usage ${level}">
    <span>${esc(label)}</span>
    <div class="q-bar" role="progressbar" aria-label="上下文占用" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${progress}" aria-valuetext="${esc(label)}">
      <div class="q-fill${level ? ` ${level}` : ''}" style="width:${progress}%"></div>
    </div>
    ${level === 'err' ? '<span class="context-hint">可在模型设置中压缩会话</span>' : ''}
  </div>`;
}

function cancelReasonLabel(reason) {
  const labels = {
    manual: '手动中止', idle_timeout: '空闲超时中止', max_runtime: '达最大总时长中止',
  };
  return labels[String(reason).toLowerCase().replace(/[- ]/g, '_')] || String(reason);
}

const streamTruncation = /^\.\.\.\[earlier stream omitted to prevent memory bloat\]\.\.\.(?:\r?\n|$)/;

function streamForDisplay(text) {
  return (text || '').replace(streamTruncation, '［早期输出已截断，当前显示最近内容］\n');
}

function stepDetail(step) {
  return [step.command, step.detail].filter(Boolean).join('\n');
}

function stepHeading(step) {
  const raw = step.label || step.kind || '工具';
  if (step.displayLabel) return step.displayLabel;
  if (step.toolName && raw !== step.toolName) return raw;
  const labels = { read: '读取文件', edit: '修改文件', write: '写入文件', grep: '搜索代码',
    bash: '运行命令', powershell: '运行命令', agent_start: '任务已启动', agent_end: '执行已结束' };
  const command = String(step.command || '').replace(/\s+/g, ' ').trim();
  const title = labels[raw] || raw;
  return command ? `${title} · ${command.length > 120 ? `${command.slice(0, 119)}…` : command}` : title;
}

function filePatch(file) {
  return file.patch || file.diffText || file.diff || '';
}

function renderFileDiff(file, index, jobId) {
  const key = `diff-file:${jobId}:${index}:${file.path}`;
  const patch = filePatch(file);
  const untracked = file.untracked || file.status === '??';
  const previewOnly = file.truncated || file.previewOnly || file.binary;
  return `<details class="tl-card diff-file" data-detail-key="${esc(key)}" ${isDetailOpen(key) ? 'open' : ''}>
    <summary>
      <span class="badge ${untracked ? 'warn' : ''}">${esc(untracked ? '未跟踪' : file.status || 'M')}</span>
      <span class="tl-title-text" title="${esc(file.path)}">${esc(file.path)}</span>
      <span class="diff-counts"><span class="diff-added">+${esc(file.added ?? 0)}</span> / <span class="diff-removed">-${esc(file.removed ?? 0)}</span></span>
    </summary>
    <div class="tl-card-body">
      ${file.truncated ? '<span class="muted">补丁内容已截断</span>' : ''}
      ${patch ? `<div class="tl-copy-row"><button type="button" class="btn" id="diff-copy-${index}">${previewOnly ? '复制预览' : '复制补丁'}</button></div>
          <pre class="tl-code diff-patch" data-scroll-key="${esc(key)}">${esc(patch)}</pre>`
        : `<span class="muted">${file.binary ? '二进制文件没有文本补丁。' : '此文件没有可预览的补丁。'}</span>`}
    </div>
  </details>`;
}

function renderJobInspectorHtml(job, emptyMessage) {
  if (!job) {
    return `<section class="card"><div class="muted">${esc(emptyMessage)}</div></section>`;
  }

  const [statusZh, badgeCls] = jobStatuses[job.status] || [job.status || '', ''];
  const phaseZh = job.status === 'running' ? phaseLabel(job) : statusZh;
  const replyText = job.responseText || job.liveText || '';
  const tu = job.tokenUsage;
  const ttft = Number(job.ttftMs);
  const ttftText = job.ttftMs != null && Number.isFinite(ttft) && ttft >= 0 ? `首字 ${(ttft / 1000).toFixed(1)}s` : '';
  const rawCost = tu?.cost?.total ?? tu?.cost;
  const cost = Number(rawCost);
  const costCurrency = tu?.costCurrency || tu?.cost?.currency || tu?.currency;
  const costLabel = tu?.costScope === 'turn' ? '单次花费' : tu?.costScope === 'session' ? '会话累计花费' : '花费';
  const costText = rawCost != null && Number.isFinite(cost) && (cost > 0 || (cost === 0 && tu?.costScope))
    ? `${costLabel} ${costCurrency ? money(cost, costCurrency, 8) : cost.toLocaleString('zh-CN', { maximumFractionDigits: 8 })}` : '';
  const tokenSummary = tu ? tokenUsageSummary(tu) : null;
  const tokenTitle = tokenSummary
    ? `未命中输入 ${tokenSummary.uncachedInputTokens.toLocaleString('zh-CN')} · 缓存命中 ${tokenSummary.cachedInputTokens.toLocaleString('zh-CN')}${tokenSummary.cacheWriteTokens > 0 ? ` · 缓存写入 ${tokenSummary.cacheWriteTokens.toLocaleString('zh-CN')}` : ''}`
    : '';
  const speed = jobSpeed(job);
  const liveTokPerSec = Number(speed.liveTokPerSec) || 0;
  const avgTokPerSec = Number(speed.avgTokPerSec) || 0;
  const peakTokPerSec = Number(speed.peakTokPerSec) || 0;
  const speedParts = [];
  if (job.status === 'running' && liveTokPerSec > 0) speedParts.push(`⚡ ${fmtTokPerSec(liveTokPerSec, true)} tok/s`);
  if (avgTokPerSec > 0) speedParts.push(`${job.status === 'running' ? '均速' : '⚡ 均速'} ${fmtTokPerSec(avgTokPerSec, true)} tok/s`);
  if (job.status !== 'running' && peakTokPerSec > 0) speedParts.push(`峰值 ${fmtTokPerSec(peakTokPerSec)} tok/s`);
  const speedText = speedParts.join(' · ');
  const promptText = job.prompt || job.promptPreview || '';
  const promptOneLine = promptText.replace(/\s+/g, ' ').trim();
  const promptPreview = promptOneLine.length > 72 ? `${promptOneLine.slice(0, 69)}...` : promptOneLine;

  const rawSteps = job.steps || [];
  const timelineBlocks = rawSteps.map((step, index) => {
    const key = `step:${job.jobId}:${step.stepId || step.key || index}`;
    const detail = stepDetail(step);
    const time = new Date(step.ts).toLocaleTimeString('zh-CN');
    const badExit = step.exitCode != null && Number(step.exitCode) !== 0;
    const label = stepHeading(step);
    const title = `<span class="tl-title-prose" title="${esc(label)}">${esc(label)}</span>${badExit ? `<span class="badge fail">退出码 ${esc(step.exitCode)}</span>` : ''}<span class="muted">${esc(time)}</span>`;
    if (!detail) return `<div class="tl-note">${title}</div>`;
    return `<details class="tl-card" data-detail-key="${esc(key)}" ${isDetailOpen(key) ? 'open' : ''}>
      <summary><span class="tl-dot ${step.status === 'running' ? 'running' : step.status === 'failed' || badExit ? 'failed' : ''}"></span>${title}</summary>
      <div class="tl-card-body">
        <div class="tl-copy-row"><button type="button" class="btn" id="step-copy-${index}">复制</button></div>
        <pre class="tl-code" data-scroll-key="${esc(key)}">${esc(streamForDisplay(detail))}</pre>
      </div></details>`;
  });
  const promptKey = `prompt:${job.jobId}`;
  const timelineKey = `timeline:${job.jobId}`;
  const reasoningKey = `reasoning:${job.jobId}`;
  const diffKey = `diff:${job.jobId}`;
  const fileDiffs = Array.isArray(job.fileDiffs) ? job.fileDiffs : [];
  const diffCount = fileDiffs.length || job.changedFiles?.length || 0;
  const summaryStats = `${rawSteps.length} 条记录`;

  const badgeText = statusZh === phaseZh ? statusZh : `${statusZh} · ${phaseZh}`;
  const cancelLabel = job.phase === 'cancelling' ? '正在中止…' : job.phase === 'finalizing' ? '正在收尾…' : '中止任务';
  return `
    <section class="card">
      <div class="card-head">
        <div class="row">
          <span class="badge ${badgeCls}">${esc(badgeText)}</span>
          ${selectionBadge(job)}
          <strong title="${esc(job.modelFullId || job.model)}">${esc(job.model || 'default')} · ${esc(job.reasoningEffort || 'default')}</strong>
          <span class="muted">${esc(job.sandbox || '')} · ${fmtDur(job.durationMs)}${speedText ? ` · <span class="speed-metric">${esc(speedText)}</span>` : ''}</span>
        </div>
        <div class="row">
          <button type="button" class="btn" id="btn-copy-prompt" ${job.prompt ? '' : 'disabled'}>复制 Prompt</button>
          <button type="button" class="btn" id="btn-inspector-bottom" title="一键下滑到最新执行步骤与最终回复">↓ 到底部</button>
          ${job.status === 'running' ? `<button type="button" class="btn btn-danger" id="btn-job-cancel" data-id="${esc(job.jobId)}" ${['cancelling', 'finalizing'].includes(job.phase) ? 'disabled' : ''}>${cancelLabel}</button>` : ''}
        </div>
      </div>

      <div class="muted">
        工作目录：<code>${esc(job.cwd || '-')}</code> · 会话线程：<code>${esc(job.threadId || '生成中')}</code>
      </div>

      ${tu || ttftText || costText ? `<div class="task-metrics row muted">
        ${tu ? `<span class="token-usage" title="${esc(tokenTitle)}">Tokens: 输入 ${tokenSummary.totalInputTokens} (缓存 ${esc(fmtCachePercent(tokenSummary.cacheHitPercent))}) / 输出 ${tokenSummary.outputTokens} · 总计 ${tokenSummary.totalTokens}</span>` : ''}
        ${ttftText ? `<span>${esc(ttftText)}</span>` : ''}${costText ? `<span>${esc(costText)}</span>` : ''}
      </div>` : ''}
      ${renderContextUsage(tu?.contextUsage)}
      ${job.status === 'cancelled' && job.cancelReason ? `<div class="muted">${esc(cancelReasonLabel(job.cancelReason))}</div>` : ''}
      ${job.archiveError ? `<div class="inline-warning">归档失败，结果暂存于内存。${esc(job.archiveError)}</div>` : ''}
      ${job.error ? `<div class="${job.status === 'failed' || job.status === 'interrupted' ? 'inline-warning' : 'muted'}">${esc(job.error)}</div>` : ''}

      ${job.status === 'running' ? `
        <div class="row">
          <input type="text" id="wb-steer-input" value="${esc(steerDraft)}" placeholder="向运行中的 StepCode 实时追加纠偏指令 (Steer)..." style="flex:1;" />
          <button type="button" class="btn btn-primary" id="wb-steer-send" data-id="${esc(job.jobId)}">发送纠偏</button>
        </div>
      ` : ''}

      <div class="inspector-disclosures">
        <details class="tl-acc" data-detail-key="${esc(promptKey)}" ${isDetailOpen(promptKey, false) ? 'open' : ''}>
          <summary>
            <span class="disclosure-title">提示词原文 (${promptText.length} 字) · <span class="muted">${esc(promptPreview)}</span></span>
          </summary>
          <div class="tl-acc-body">
            <pre class="pre-box" style="max-height:240px;margin:0;" data-scroll-key="prompt-pre:${esc(job.jobId)}">${esc(promptText)}</pre>
          </div>
        </details>

        ${timelineBlocks.length > 0 ? `
          <details class="tl-acc" data-detail-key="${esc(timelineKey)}" ${isDetailOpen(timelineKey, true) ? 'open' : ''}>
            <summary>
              <span class="row">
                <span class="tl-dot ${job.status === 'running' ? 'running' : job.status === 'interrupted' ? 'interrupted' : job.status === 'failed' ? 'failed' : ''}"></span>
                <span>${job.status === 'running' ? `正在执行 · ${esc(phaseZh)} ${fmtDur(job.durationMs)}` : `执行过程与命令摘要 · ${fmtDur(job.durationMs)}`}</span>
                <span class="muted">${esc(summaryStats)}</span>
              </span>
            </summary>
            <div class="tl-acc-body">
              <div class="tl-list">
                ${timelineBlocks.join('')}
              </div>
            </div>
          </details>
        ` : ''}

        ${job.reasoningBuffer ? `
          <details class="tl-acc" data-detail-key="${esc(reasoningKey)}" ${isDetailOpen(reasoningKey, false) ? 'open' : ''}>
            <summary>推理过程 (${job.reasoningBuffer.length} 字)${streamTruncation.test(job.reasoningBuffer) ? ' · 已截断' : ''}</summary>
            <div class="tl-acc-body">
              <pre class="pre-box" style="max-height:260px;margin:0;" data-scroll-key="reasoning-pre:${esc(job.jobId)}">${esc(streamForDisplay(job.reasoningBuffer))}</pre>
            </div>
          </details>
        ` : ''}

        ${diffCount || job.diffStat || job.diffText ? `
          <details class="tl-acc" data-detail-key="${esc(diffKey)}" ${isDetailOpen(diffKey, true) ? 'open' : ''}>
            <summary>Git 工作区差异 (${diffCount} 个文件)</summary>
            <div class="tl-acc-body">
              ${fileDiffs.length ? fileDiffs.map((file, index) => renderFileDiff(file, index, job.jobId)).join('')
                : `<pre class="pre-box" style="max-height:180px;margin:0;" data-scroll-key="diff-pre:${esc(job.jobId)}">${esc((job.changedFiles || []).map((f) => `${f.status || 'M'} ${f.path}`).join('\n') + (job.diffStat ? `\n\n${job.diffStat}` : '') + (job.diffText ? `\n\n${job.diffText}` : ''))}</pre>`}
            </div>
          </details>
        ` : ''}

        <details class="tl-acc reply-details" data-detail-key="reply:${esc(job.jobId)}" ${isDetailOpen("reply:" + job.jobId, true) ? "open" : ""}>
          <summary>${job.status === 'running' ? '实时回复' : '完整回复'} (${replyText.length} 字)</summary>
          <div class="pre-box" data-scroll-key="reply-pre:${esc(job.jobId)}">${esc(replyText ? streamForDisplay(replyText) : job.status === 'running' ? '等待 StepCode 响应…' : '暂无回复')}</div>
        </details>
      </div>
      <div class="inspector-foot row" style="justify-content:flex-end;">
        <button type="button" class="btn" id="btn-copy-reply-bottom" ${replyText ? '' : 'disabled'}>复制回复</button>
        <button type="button" class="btn" id="btn-inspector-top" title="一键回到顶部控制栏与任务概览">↑ 到顶部</button>
      </div>
    </section>
  `;
}

function bindControlBarEvents() {
  updateQuotaRefreshButtons();
  document.getElementById('wb-refresh-quota')?.addEventListener('click', refreshPanelQuota);
  const savePatch = async (patch, setAsDefault = false) => {
    const cid = getCurrentConvId();
    if (setAsDefault && !cid) return;
    try {
      const body = cid ? { conversationId: cid, conversationState: patch } : { settings: patch };
      if (setAsDefault) body.setAsDefault = true;
      const res = await api('/api/settings', { method: 'POST', body });
      if (!applyConfigResponse(res, cid)) return;
      updateTopSub();
      showToast(setAsDefault ? '已设为新对话默认配置' : cid ? '当前对话配置已更新（不影响其他对话）' : '新对话默认配置已更新');
      lastDynamicSig = '';
      lastControlSig = '';
      renderActiveTab(true);
    } catch (err) {
      showToast(`保存失败: ${err.message}`);
    }
  };

  document.getElementById('wb-model-sel')?.addEventListener('change', (e) => {
    void savePatch({ model: e.target.value || null });
  });
  document.getElementById('wb-quick-auto')?.addEventListener('click', () => {
    const cid = getCurrentConvId();
    const conv = panelConfig(cid);
    const settings = state.settings || {};
    if (isAgentAuto(conv.model) && isAgentAuto(conv.reasoningEffort)) {
      const configuredModel = state.configDefaults?.model || null;
      const configuredEffort = state.configDefaults?.defaultThinkingLevel || null;
      const inheritedModel = (cid && settings.defaultModel) || configuredModel;
      const inheritedEffort = (cid && settings.defaultReasoningEffort) || configuredEffort;
      void savePatch({
        model: isAgentAuto(inheritedModel) ? configuredModel : inheritedModel,
        reasoningEffort: isAgentAuto(inheritedEffort) ? configuredEffort : inheritedEffort,
      });
    } else {
      void savePatch({ model: AGENT_AUTO_VALUE, reasoningEffort: AGENT_AUTO_VALUE });
    }
  });
  document.getElementById('wb-auto-max-chips')?.addEventListener('click', (e) => {
    const btn = e.target.closest?.('[data-auto-max]');
    if (btn) void savePatch({ autoMaxReasoningEffort: btn.getAttribute('data-auto-max') });
  });
  document.getElementById('wb-chk-lock')?.addEventListener('change', (e) => {
    void savePatch({ uiLockOverride: Boolean(e.target.checked) });
  });
  document.getElementById('wb-set-default')?.addEventListener('click', () => {
    closeMoreMenus();
    const cid = getCurrentConvId();
    if (!cid || state.conversationState?.conversationId !== cid) return;
    const conv = state.conversationState;
    void savePatch({
      model: conv.model, reasoningEffort: conv.reasoningEffort,
      autoMaxReasoningEffort: conv.autoMaxReasoningEffort ?? state.settings.autoMaxReasoningEffort,
      sandbox: conv.sandbox || state.effectiveDefaults?.sandbox,
      uiLockOverride: conv.uiLockOverride ?? state.settings.defaultUiLockOverride,
    }, true);
  });
  document.getElementById('wb-sync-toml')?.addEventListener('click', async () => {
    closeMoreMenus();
    const cid = getCurrentConvId();
    try {
      const res = await api('/api/sync-config', { method: 'POST', body: { conversationId: cid || undefined } });
      if (res.configDefaults) state.configDefaults = res.configDefaults;
      showToast(res.reason === 'agent_auto'
        ? '智能选型/调档已开启，未写入 config.toml'
        : res.synced
          ? (cid ? '已将当前对话固定模型与档位写入 ~/.stepcode/config.toml' : '已将固定默认配置写入 ~/.stepcode/config.toml')
          : '没有可写入的固定模型或档位');
      await pollState(true);
    } catch (err) {
      showToast(`同步失败: ${err.message}`);
    }
  });
  document.getElementById('wb-effort-sel')?.addEventListener('change', (e) => {
    void savePatch({ reasoningEffort: e.target.value || null });
  });
  document.getElementById('wb-sandbox-chips')?.addEventListener('click', (e) => {
    const btn = e.target.closest?.('[data-sandbox]');
    if (!btn) return;
    void savePatch({ sandbox: btn.getAttribute('data-sandbox') || null });
  });
}

function bindInspectorEvents(job) {
  document.getElementById('btn-inspector-top')?.addEventListener?.('click', scrollToTop);
  document.getElementById('btn-inspector-bottom')?.addEventListener?.('click', scrollToBottom);
  document.getElementById('btn-copy-prompt')?.addEventListener('click', () => {
    void copyText(job?.prompt);
  });
  const copyReply = () => void copyText(job?.responseText || job?.liveText || '');
  document.getElementById('btn-copy-reply-bottom')?.addEventListener('click', copyReply);
  job?.steps?.forEach((step, index) => {
    document.getElementById(`step-copy-${index}`)?.addEventListener('click', () => void copyText(stepDetail(step)));
  });
  if (Array.isArray(job?.fileDiffs)) {
    job.fileDiffs.forEach((file, index) => {
      document.getElementById(`diff-copy-${index}`)?.addEventListener('click', () => void copyText(filePatch(file)));
    });
  }
  document.getElementById('btn-job-cancel')?.addEventListener('click', async (e) => {
    const button = e.currentTarget;
    if (button.disabled || !job?.jobId) return;
    button.disabled = true;
    try {
      const result = await api('/api/cancel', { method: 'POST', body: { jobId: job.jobId, conversationId: getCurrentConvId() } });
      if (result.cancelAccepted === true) showToast('已接受中止请求');
      else if (result.phase === 'cancelling') showToast('任务正在中止');
      else if (result.phase === 'finalizing') showToast('任务正在收尾，无法中止');
      else if (result.status === 'cancelled') showToast('任务已中止');
      else if (result.status && result.status !== 'running') showToast('任务已结束');
      else showToast('当前未接受中止请求');
      await pollState(true);
    } catch (err) {
      button.disabled = false;
      showToast(err.message);
    }
  });
  const steerInp = document.getElementById('wb-steer-input');
  steerInp?.addEventListener('input', (e) => {
    steerDraft = e.target.value;
  });
  document.getElementById('wb-steer-send')?.addEventListener('click', async (e) => {
    const id = e.target.getAttribute('data-id');
    const txt = steerDraft.trim();
    if (!id || !txt) return;
    try {
      await api('/api/steer', { method: 'POST', body: { jobId: id, steer: txt, conversationId: getCurrentConvId() } });
      steerDraft = '';
      showToast('已提交追加指令');
      await pollState(true);
    } catch (err) { showToast(err.message); }
  });
}

async function loadInspectorDetail(jobId, key) {
  try {
    const { job } = await api(`/api/job?id=${encodeURIComponent(jobId)}`);
    if (detailRequestKey !== key) return;
    inspectorDetail = job;
    lastInspectorSig = '';
    if (activeTab === 'monitor' || activeTab === 'history') renderActiveTab();
  } catch {
    if (detailRequestKey === key) detailRequestKey = null;
  }
}

function renderInspector(slotId, record, force, emptyMessage) {
  const key = record ? JSON.stringify([record.jobId, record.conversationId, record.status, record.updatedAt]) : '';
  if (key !== detailRequestKey) {
    detailRequestKey = key;
    if (inspectorDetail?.jobId !== record?.jobId) inspectorDetail = null;
    if (record) void loadInspectorDetail(record.jobId, key);
  }
  const sig = JSON.stringify([key, record?.durationMs, record?.phase, record?.speed, record?.tokenUsage, record?.ttftMs, record?.cancelReason]);
  if (!force && sig === lastInspectorSig) return;
  const hasDetail = record && inspectorDetail?.jobId === record.jobId
    && inspectorDetail.conversationId === record.conversationId && inspectorDetail.status === record.status;
  const job = hasDetail ? {
    ...record, ...inspectorDetail,
    durationMs: record.durationMs,
    phase: record.phase ?? inspectorDetail.phase,
    speed: record.speed ?? inspectorDetail.speed,
    tokenUsage: record.tokenUsage ?? inspectorDetail.tokenUsage,
    ttftMs: record.ttftMs ?? inspectorDetail.ttftMs,
    cancelReason: record.cancelReason ?? inspectorDetail.cancelReason,
  } : record;
  if (patchSlotHtml(document.getElementById(slotId), renderJobInspectorHtml(job, emptyMessage), () => bindInspectorEvents(job),
    { preserveSelection: !force })) {
    lastInspectorSig = sig;
  }
}

function formatConvGroupLabel(cid, meta, fallbackTitle = '') {
  if (cid === '__unassigned__') return '早期未归类记录';
  const shortId = `#${cid.slice(0, 8)}`;
  const title = meta?.title || fallbackTitle;
  const workspace = meta?.workspaceName;
  if (title) return `${[title, workspace].filter(Boolean).join(' · ')} (${shortId})`;
  if (workspace) return `工作区 ${workspace} (${shortId})`;
  return `对话 ${shortId}`;
}

function renderHistoryCard(row) {
  const [status, badge] = jobStatuses[row.status] || [row.status || '', ''];
  const speed = jobSpeed(row);
  const liveTokPerSec = Number(speed.liveTokPerSec) || 0;
  const avgTokPerSec = Number(speed.avgTokPerSec) || 0;
  const speedText = row.status === 'running'
    ? liveTokPerSec > 0 ? ` · ⚡ ${fmtTokPerSec(liveTokPerSec)} tok/s` : ''
    : avgTokPerSec > 0 ? ` · ${fmtTokPerSec(avgTokPerSec)} tok/s` : '';
  return `
    <button type="button" class="list-item ${row.jobId === manualSelectedJobId ? 'selected' : ''}" data-hist-id="${esc(row.jobId)}">
      <span class="row" style="justify-content:space-between;">
        <span><strong>${esc(row.model || 'default')}</strong> · <span class="muted">${esc(row.reasoningEffort || '')}</span></span>
        ${selectionBadge(row)}
        <span class="badge ${badge}">${esc(status)} · ${fmtDur(row.durationMs)}${speedText}</span>
      </span>
      <span class="muted" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(row.promptPreview || '')}</span>
    </button>`;
}

function renderHistoryModelOptions() {
  const options = (state.models || []).map((model) => {
    const value = modelValue(model);
    const label = model.provider && model.provider !== state.configDefaults?.defaultProvider ? value : model.displayName || model.id;
    return `<option value="${esc(value)}" ${historyModel === value ? 'selected' : ''}>${esc(label)}</option>`;
  });
  return '<option value="">全部模型</option>' + options.join('');
}

function bindHistoryClear(cid) {
  const note = document.getElementById('hist-clear-note');
  const buttons = [
    { node: document.getElementById('btn-clear-conv'), label: '清空当前对话', currentOnly: true },
    { node: document.getElementById('btn-clear-hist'), label: '清空全部', currentOnly: false },
  ].filter((button) => button.node);
  let pending;
  let expiresAt = 0;
  let timer;
  let busy = false;
  const reset = () => {
    clearTimeout(timer);
    pending = null;
    note.hidden = true;
    for (const { node, label } of buttons) node.textContent = label;
  };

  for (const button of buttons) {
    button.node.addEventListener('click', async () => {
      if (busy || getCurrentConvId() !== cid) return;
      if (pending !== button || Date.now() >= expiresAt) {
        reset();
        pending = button;
        expiresAt = Date.now() + 5000;
        button.node.textContent = `确认${button.label}？`;
        const scope = button.currentOnly ? '当前对话的全部历史' : '所有对话的历史';
        note.textContent = `将删除${scope}及任务详情，包含筛选之外的记录。5 秒内再次点击确认。`;
        note.hidden = false;
        timer = setTimeout(reset, 5000);
        return;
      }
      busy = true;
      clearTimeout(timer);
      button.node.textContent = '清空中…';
      for (const { node } of buttons) node.disabled = true;
      try {
        await api('/api/history/clear', { method: 'POST', body: button.currentOnly ? { conversationId: cid } : {} });
        manualSelectedJobId = null;
        showToast(button.currentOnly ? '当前对话历史已清空' : '全部历史已清空');
        await pollState(true);
      } catch (err) {
        showToast(`清空失败：${err.message}`);
      } finally {
        busy = false;
        reset();
        for (const { node } of buttons) node.disabled = false;
      }
    });
  }
}

function renderHistoryGroups(groups, currentCid) {
  const priority = (cid) => cid === currentCid ? 0 : cid === '__unassigned__' ? 2 : 1;
  return [...groups].sort((a, b) => priority(a.conversationId) - priority(b.conversationId) || b.updatedAt - a.updatedAt)
    .map(({ conversationId: cid, state: conv, activeJobs, history, historyCount }, idx) => {
      const key = `conv_grp_${cid}`;
      const calls = [...activeJobs, ...history];
      const label = formatConvGroupLabel(cid, conv, calls.find((r) => r.conversationTitle)?.conversationTitle);
      const summary = state.conversationStates?.[cid];
      const model = conv?.model || summary?.effectiveModel || state.settings?.defaultModel || state.configDefaults?.model || 'auto';
      const effort = conv?.reasoningEffort || summary?.effectiveReasoningEffort || state.settings?.defaultReasoningEffort || state.configDefaults?.defaultThinkingLevel || 'auto';
      const modelText = displayModel(model, 'auto');
      const effortText = displayEffort(effort, 'auto');
      return `
        <details class="conv-group" data-detail-key="${esc(key)}" ${isDetailOpen(key, idx < 3 || cid === currentCid) ? 'open' : ''}>
          <summary class="conv-group-head">
            <strong>${esc(label)}</strong>
            ${cid === currentCid ? '<span class="badge ok">当前对话</span>' : ''}
            ${conv?.model || conv?.reasoningEffort ? `<span class="badge">${esc(modelText)} · ${esc(effortText)}</span>` : ''}
            ${activeJobs.length ? `<span class="badge run">运行中 ${activeJobs.length}</span>` : ''}
            <span class="muted">${activeJobs.length + historyCount} 次调用</span>
          </summary>
          <div class="conv-group-body">${calls.map(renderHistoryCard).join('') || '<span class="muted">暂无调用记录</span>'}</div>
        </details>`;
    }).join('');
}

function renderThreadPreview(preview, index) {
  if (!preview) return '';
  const content = preview.loading ? '正在读取最近消息…'
    : preview.error ? `<span class="inline-warning">${esc(preview.error)}</span>`
      : preview.messages.length ? preview.messages.map(({ role, text }) =>
        `<div><strong>${esc(role)}</strong><span>${esc(text)}</span></div>`).join('')
        : '暂无可预览的消息';
  return `<div class="thread-preview" id="thread-preview-content-${index}">${content}</div>`;
}

function renderThreadsCard(threads, cid) {
  return `<section class="card">
    <div class="card-head"><span class="card-title">活跃会话线程 (${threads.length})</span></div>
    <div class="thread-list">
      ${threads.length ? threads.map((thread, index) => {
        const { threadId } = thread;
        const title = thread.title || `线程 #${threadId.slice(0, 8)}`;
        const updated = new Date(thread.updatedAt ?? NaN);
        const updatedText = Number.isFinite(updated.getTime()) ? updated.toLocaleString('zh-CN', { hour12: false }) : '更新时间未知';
        const preview = threadPreview?.conversationId === cid && threadPreview?.threadId === threadId ? threadPreview : null;
        const action = pendingThreadActions.get(threadId);
        const disabled = action || preview?.loading ? 'disabled' : '';
        return `<div class="thread-item ${forkedThreadId === threadId ? 'is-forked' : ''}">
          <div class="row thread-heading">
            <strong title="${esc(threadId)}">${esc(title)}</strong>
            ${forkedThreadId === threadId ? '<span class="badge ok">新分支</span>' : ''}
          </div>
          <div class="muted thread-meta">${esc(thread.model || '模型未知')} · ${esc(thread.sandbox || '沙盒未知')} · ${esc(updatedText)}${thread.sessionKey ? ` · ${esc(thread.sessionKey)}` : ''}</div>
          ${thread.cwd ? `<div class="muted thread-meta">${esc(thread.cwd)}</div>` : ''}
          <div class="row thread-actions">
            <button type="button" class="btn" id="thread-copy-${index}">复制 ID</button>
            <button type="button" class="btn" id="thread-preview-${index}" aria-expanded="${Boolean(preview)}" ${action ? 'disabled' : ''}>${preview ? '收起预览' : '预览'}</button>
            <button type="button" class="btn" id="thread-fork-${index}" ${disabled}>${action === 'fork' ? '派生中…' : '派生分支 (Fork)'}</button>
            <button type="button" class="btn" id="thread-compact-${index}" ${disabled}>${action === 'compact' ? '压缩中…' : '压缩'}</button>
            <button type="button" class="btn btn-danger" id="thread-close-${index}" title="从桥接列表移除线程" ${disabled}>${action === 'close' ? '移除中…' : '移除'}</button>
          </div>
          ${renderThreadPreview(preview, index)}
        </div>`;
      }).join('') : '<div class="muted">暂无持久化会话线程</div>'}
    </div>
  </section>`;
}

function recentThreadMessages(messages) {
  const roles = { user: '用户', assistant: 'StepCode', toolResult: '工具结果', tool: '工具结果', system: '系统' };
  return (Array.isArray(messages) ? messages : []).slice(-8).map((message) => {
    const content = message?.content ?? message?.text;
    const raw = typeof content === 'string' ? content : Array.isArray(content)
      ? content.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text).join(' ') : '';
    const text = raw.replace(/\s+/g, ' ').trim();
    return { role: roles[message?.role] || message?.role || '消息', text: text.length > 240 ? `${text.slice(0, 239)}…` : text };
  }).filter((message) => message.text).slice(-5);
}

async function toggleThreadPreview(threadId) {
  const cid = getCurrentConvId();
  if (!cid || pendingThreadActions.has(threadId)) return;
  if (threadPreview?.conversationId === cid && threadPreview?.threadId === threadId) {
    threadPreview = null;
    renderActiveTab();
    return;
  }
  const preview = { conversationId: cid, threadId, loading: true, messages: [] };
  threadPreview = preview;
  renderActiveTab();
  try {
    const result = await api('/api/thread', { method: 'POST', body: { action: 'read', threadId, conversationId: cid } });
    preview.messages = recentThreadMessages(result.messages);
  } catch (err) {
    preview.error = `读取会话失败：${err.message}`;
  } finally {
    preview.loading = false;
    if (threadPreview === preview && cid === getCurrentConvId() && activeTab === 'settings') renderActiveTab();
  }
}

async function runThreadAction(threadId, action) {
  const cid = getCurrentConvId();
  if (!cid || pendingThreadActions.has(threadId) || (threadPreview?.threadId === threadId && threadPreview.loading)) return;
  pendingThreadActions.set(threadId, action);
  renderActiveTab();
  try {
    const result = await api('/api/thread', { method: 'POST', body: { action, threadId, conversationId: cid } });
    if (cid !== getCurrentConvId()) return;
    if (action === 'fork') {
      if (!result.threadId) throw new Error('派生结果缺少新线程 ID。');
      forkedThreadId = result.threadId;
      showToast(`已派生分支 #${forkedThreadId.slice(0, 8)}`);
    } else if (action === 'close') {
      if (threadPreview?.threadId === threadId) threadPreview = null;
      showToast('线程已从桥接列表移除');
    } else {
      if (threadPreview?.threadId === threadId) threadPreview = null;
      showToast('会话上下文已压缩');
    }
    await pollState(true);
  } catch (err) {
    if (cid === getCurrentConvId()) showToast(`线程操作失败：${err.message}`);
  } finally {
    pendingThreadActions.delete(threadId);
    if (cid === getCurrentConvId() && activeTab === 'settings') renderActiveTab();
  }
}

function bindThreadEvents(threads) {
  threads.forEach(({ threadId }, index) => {
    document.getElementById(`thread-copy-${index}`)?.addEventListener('click', () => void copyText(threadId));
    document.getElementById(`thread-preview-${index}`)?.addEventListener('click', () => void toggleThreadPreview(threadId));
    for (const action of ['fork', 'compact', 'close']) {
      document.getElementById(`thread-${action}-${index}`)?.addEventListener('click', () => void runThreadAction(threadId, action));
    }
  });
}

function renderActiveTab(force = false) {
  const container = document.getElementById('tab-content');
  if (!container) return;
  const cid = getCurrentConvId();

  if (activeTab === 'monitor') {
    if (container.getAttribute('data-layout') !== 'monitor') {
      lastControlSig = '';
      lastActiveListSig = '';
      lastInspectorSig = '';
      container.setAttribute('data-layout', 'monitor');
      container.innerHTML = `
        <div style="display:grid;gap:12px;">
          <div id="mon-control-slot"></div>
          <div id="mon-active-slot"></div>
          <div id="mon-inspector-slot"></div>
        </div>
      `;
      document.getElementById('mon-active-slot').addEventListener('click', (e) => {
        const card = e.target.closest('[data-pick-job]');
        if (card) selectJob(card.getAttribute('data-pick-job'));
        if (e.target.closest('#mon-view-history')) {
          historyScope = 'grouped';
          switchTab('history');
        }
      });
    }

    const ctrlSig = JSON.stringify({
      cid, conv: state.conversationState, effective: state.effectiveDefaults,
      settings: state.settings,
      models: state.models,
      configDefaults: state.configDefaults,
      quota: state.quota,
    });
    if (force || ctrlSig !== lastControlSig) {
      const ctrlSlot = document.getElementById('mon-control-slot');
      if (!isSelectBusyInside(ctrlSlot)) {
        lastControlSig = ctrlSig;
        patchSlotHtml(ctrlSlot, renderControlBarHtml(), bindControlBarEvents);
      }
    }

    const current = cid && state.conversationId === cid;
    const myActiveList = current ? state.conversationActiveJobs || [] : [];
    const myHistory = current ? state.conversationHistory || [] : [];
    const otherActive = (state.activeJobs || []).length - myActiveList.length;
    const manualSelectedJob = myActiveList.find((j) => j.jobId === manualSelectedJobId)
      || myHistory.find((j) => j.jobId === manualSelectedJobId);
    const targetJob = manualSelectedJob || myActiveList[0] || myHistory[0] || null;
    const activeSig = JSON.stringify([myActiveList, otherActive, targetJob?.jobId]);
    if (force || activeSig !== lastActiveListSig) {
      const activeHtml = myActiveList.length > 0 ? `
        <section class="card">
          <div class="card-head"><span class="card-title">正在运行中的 StepCode 任务 (${myActiveList.length})</span></div>
          ${myActiveList.map((j) => `
            <button type="button" class="list-item ${j.jobId === targetJob?.jobId ? 'selected' : ''}" data-pick-job="${esc(j.jobId)}">
              <span class="row" style="justify-content:space-between;">
                <strong>${esc(j.model || 'default')} · ${esc(j.reasoningEffort || '')}</strong>
                ${selectionBadge(j)}
                <span class="badge run">${esc(phaseLabel(j))} · ${fmtDur(j.durationMs)}${Number(jobSpeed(j).liveTokPerSec) > 0 ? ` · ⚡ ${fmtTokPerSec(jobSpeed(j).liveTokPerSec)} tok/s` : ''}</span>
              </span>
              <span class="muted">${esc(j.lastStep || j.promptPreview || '')}</span>
            </button>
          `).join('')}
        </section>
      ` : '';
      const banner = otherActive ? `
        <div class="background-jobs">
          <span>其他 AGY 对话有 ${otherActive} 个任务正在后台运行 ·</span>
          <button type="button" class="btn" id="mon-view-history">查看按对话归类记录</button>
        </div>` : '';
      const slot = document.getElementById('mon-active-slot');
      if (patchSlotHtml(slot, activeHtml + banner)) lastActiveListSig = activeSig;
    }

    renderInspector('mon-inspector-slot', targetJob, force, '当前 AGY 对话暂无 StepCode 调用记录。开启上方开关后在对话中发起编码任务，记录会自动归入本对话。');
    return;
  }

  if (activeTab === 'history') {
    const modelOptions = renderHistoryModelOptions();
    if (container.getAttribute('data-layout') !== 'history' || container.getAttribute('data-history-cid') !== cid) {
      lastHistListSig = '';
      lastInspectorSig = '';
      lastHistoryOptions = modelOptions;
      container.setAttribute('data-layout', 'history');
      container.setAttribute('data-history-cid', cid);
      container.innerHTML = `
        <div style="display:grid;gap:12px;">
          <section class="card">
            <div class="card-head">
              <span class="card-title" id="hist-title">调用记录</span>
              <div class="row">
                ${cid ? '<button type="button" class="btn btn-danger" id="btn-clear-conv">清空当前对话</button>' : ''}
                <button type="button" class="btn btn-danger" id="btn-clear-hist">清空全部</button>
              </div>
            </div>
            <div class="hist-filters">
              <input type="text" id="hist-search" aria-label="搜索提示词、回复摘要、Job ID 或 Thread ID" value="${esc(historySearchDraft)}" placeholder="提示词 / 回复摘要 / Job ID / Thread ID" />
              <select id="hist-scope" aria-label="对话范围">
                <option value="grouped" ${historyScope === 'grouped' ? 'selected' : ''}>按 AGY 对话自动归类（全部）</option>
                <option value="current" ${historyScope === 'current' ? 'selected' : ''} ${cid ? '' : 'disabled'}>仅当前 AGY 对话</option>
              </select>
              <select id="hist-model" aria-label="模型筛选">
                ${modelOptions}
              </select>
            </div>
            <div class="inline-warning" id="hist-clear-note" role="status" hidden></div>
            <div id="hist-list-slot" data-scroll-key="history-list"></div>
          </section>
          <div id="hist-inspector-slot"></div>
        </div>
      `;
      document.getElementById('hist-search')?.addEventListener('input', (e) => {
        historySearchDraft = e.target.value;
        clearTimeout(historySearchTimer);
        historySearchTimer = setTimeout(() => {
          historySearch = historySearchDraft.trim();
          if (activeTab === 'history') void pollState(true);
        }, 220);
      });
      document.getElementById('hist-model')?.addEventListener('change', (e) => {
        historyModel = e.target.value;
        void pollState(true);
      });
      document.getElementById('hist-scope')?.addEventListener('change', (e) => {
        historyScope = e.target.value;
        renderActiveTab(true);
      });
      document.getElementById('hist-list-slot')?.addEventListener('click', (e) => {
        const card = e.target.closest('[data-hist-id]');
        if (card) selectJob(card.getAttribute('data-hist-id'));
      });
      bindHistoryClear(cid);
    }
    const modelSelect = document.getElementById('hist-model');
    if (modelSelect && modelOptions !== lastHistoryOptions && !isSelectBusyInside(modelSelect)) {
      modelSelect.innerHTML = modelOptions;
      lastHistoryOptions = modelOptions;
    }

    const groups = (state.conversationGroups || []).filter((g) => historyScope !== 'current' || g.conversationId === cid);
    const rows = groups.flatMap((g) => [...g.activeJobs, ...g.history]);
    const count = groups.reduce((total, g) => total + g.historyCount + g.activeJobs.length, 0);
    const histTitle = document.getElementById('hist-title');
    if (histTitle) histTitle.textContent = `调用记录 (${count})`;

    const listSig = JSON.stringify([groups, state.conversationStates, manualSelectedJobId, historyScope, cid]);
    if (force || listSig !== lastHistListSig) {
      const listHtml = groups.length === 0
        ? '<div class="muted">暂无符合条件的调用记录</div>'
        : renderHistoryGroups(groups, cid);
      if (patchSlotHtml(document.getElementById('hist-list-slot'), listHtml)) lastHistListSig = listSig;
    }

    const selected = rows.find((r) => r.jobId === manualSelectedJobId);
    renderInspector('hist-inspector-slot', selected, force, '选择上方的一条调用记录可查看完整详情。');
    return;
  }

  container.removeAttribute('data-layout');
  const activeEl = document.activeElement;
  if (!force && ((activeEl && ['INPUT', 'TEXTAREA'].includes(activeEl.tagName)) || isSelectBusyInside(container))) {
    return;
  }

  if (activeTab === 'settings') {
    const s = state.settings || {};
    const dockValue = !isGlobalOverlayEnabled(s) ? 'sidebar' : (s.capsuleDockMode === 'composer' ? 'composer' : 'dual');
    const diag = state.diagnostics || {};
    const threads = (state.threads || []).filter((thread) => thread.conversationId === cid && thread.threadId)
      .sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0));
    const sig = JSON.stringify([activeTab, s, diag, threads, state.quota, state.providerConfig,
      threadPreview, forkedThreadId, [...pendingThreadActions]]);
    if (!force && sig === lastDynamicSig) return;

    const html = `
      <div style="display:grid;gap:12px;">
        ${renderQuotaCardHtml()}
        <section class="card">
          <div class="card-head"><span class="card-title">新对话默认模型与开关</span></div>
          <div class="grid-2 default-controls">
            <label class="row"><input type="checkbox" role="switch" id="set-default-stepcode" ${s.defaultStepCodeEnabled ? 'checked' : ''} />新对话默认开启 StepCode</label>
            <label>默认模型<select id="set-default-model">
              <option value="">跟随 config.toml (${esc(displayModel(state.configDefaults?.model, 'auto'))})</option>
              <option value="${AGENT_AUTO_VALUE}" ${isAgentAuto(s.defaultModel) ? 'selected' : ''}>由 Gemini 智能选择（按任务匹配模型）</option>
              ${modelOptions(s.defaultModel)}
            </select></label>
            <label>默认思考档位<select id="set-default-effort">
              <option value="">跟随 config.toml (${esc(displayEffort(state.configDefaults?.defaultThinkingLevel, 'auto'))})</option>
              <option value="${AGENT_AUTO_VALUE}" ${isAgentAuto(s.defaultReasoningEffort) ? 'selected' : ''}>由 Gemini 智能选择（按难度调档 · 甜点 high）</option>
              ${effortOptions(s.defaultModel || state.configDefaults?.model, s.defaultReasoningEffort)}
            </select></label>
            <label>默认沙盒<select id="set-default-sandbox">
              ${sandboxChoices.map(([sb, label]) => `<option value="${sb}" ${s.defaultSandbox === sb ? 'selected' : ''}>${label}</option>`).join('')}
            </select></label>
            <label>默认智能调档上限<select id="set-default-auto-max">
              ${AUTO_MAX_EFFORTS.map((lv) => `<option value="${lv}" ${(s.autoMaxReasoningEffort || 'max') === lv ? 'selected' : ''}>不超过 ${lv}</option>`).join('')}
            </select></label>
          </div>
          <label class="settings-check"><input type="checkbox" id="set-autosync" ${s.syncToConfigToml ? 'checked' : ''} />更改新对话默认模型或档位时同步写入 ~/.stepcode/config.toml</label>
        </section>
        <section class="card">
          <div class="card-head"><span class="card-title">界面外观与运行策略</span></div>
          <div class="grid-2">
            <label class="field"><span class="muted">外观主题</span>
              <select id="set-theme">
                <option value="auto" ${(s.uiTheme || 'auto') === 'auto' ? 'selected' : ''}>自动（跟随 Antigravity 宿主）</option>
                <option value="dark" ${s.uiTheme === 'dark' ? 'selected' : ''}>深色主题</option>
                <option value="light" ${s.uiTheme === 'light' ? 'selected' : ''}>浅色主题</option>
              </select>
            </label>
            <label class="field"><span class="muted">悬浮胶囊停靠位置</span>
              <select id="set-dock">
                <option value="dual" ${dockValue === 'dual' ? 'selected' : ''}>双栖：主窗口顶栏胶囊 + 右侧辅助栏</option>
                <option value="composer" ${dockValue === 'composer' ? 'selected' : ''}>输入栏：聊天输入框底部 + 右侧辅助栏</option>
                <option value="sidebar" ${dockValue === 'sidebar' ? 'selected' : ''}>仅右侧辅助栏（所有对话全局隐藏胶囊）</option>
              </select>
            </label>
            <label class="field"><span class="muted">单次 MCP 前台等待窗口（秒）</span>
              <input type="number" id="set-wait" min="10" max="120" value="${esc(s.defaultWaitSec ?? 90)}" />
            </label>
            <label class="field"><span class="muted">无事件卡死检测（秒，0 为不限制）</span>
              <input type="number" id="set-idle" min="0" max="86400" value="${esc(s.idleTimeoutSec ?? 0)}" />
            </label>
            <label class="field"><span class="muted">单任务最大总时长（秒，0 为不限）</span>
              <input type="number" id="set-max" min="0" max="86400" value="${esc(s.maxRuntimeSec ?? 0)}" />
            </label>
          </div>
          <div class="row settings-save-row"><button type="button" class="btn btn-primary" id="set-save-timeouts">保存参数</button></div>
        </section>
        ${renderProviderCard()}
        ${renderThreadsCard(threads, cid)}
        <details class="card diag-details" data-detail-key="local-diagnostics" ${isDetailOpen('local-diagnostics') ? 'open' : ''}>
          <summary class="card-title">本地运行诊断<span class="diag-status">${diag.connected ? 'RPC 已连接' : 'RPC 待唤醒'} · ${diag.workerCount != null ? `${diag.workerCount} Workers` : 'Workers 未知'}</span></summary>
          <pre class="pre-box" id="diag-pre" data-scroll-key="diag-pre">${esc(JSON.stringify({
            rpcConnected: diag.connected,
            rpcPid: diag.pid,
            stepcodeExecutable: diag.resolvedBin,
            workers: diag.workerCount,
            metadataError: diag.metadataError,
            configTomlDefaults: state.configDefaults,
          }, null, 2))}</pre>
        </details>
      </div>
    `;
    const oldCard = container.querySelector('#provider-card');
    const oldForm = oldCard && document.getElementById('provider-form');
    const providerVersion = JSON.stringify(state.providerConfig || {});
    if (patchSlotHtml(container, html, () => {
      const card = container.querySelector('#provider-card');
      if (oldCard && oldCard.dataset.version === providerVersion) card.replaceWith(oldCard);
      else card.dataset.version = providerVersion;
      if (document.getElementById('provider-form') !== oldForm) bindProviderForm();
      document.getElementById('refresh-quota')?.addEventListener('click', refreshPanelQuota);
      for (const [id, key] of Object.entries({
        'set-default-stepcode': 'defaultStepCodeEnabled', 'set-default-model': 'defaultModel',
        'set-default-effort': 'defaultReasoningEffort', 'set-default-sandbox': 'defaultSandbox',
        'set-default-auto-max': 'autoMaxReasoningEffort',
      })) {
        document.getElementById(id)?.addEventListener('change', async (e) => {
          const value = key === 'defaultStepCodeEnabled' ? e.target.checked : e.target.value || null;
          try {
            await api('/api/settings', { method: 'POST', body: { settings: { [key]: value } } });
            showToast('新对话默认配置已更新');
            await pollState(true);
          } catch (err) {
            showToast(`保存失败: ${err.message}`);
          }
        });
      }
      document.getElementById('set-theme')?.addEventListener('change', async (e) => {
        const uiTheme = e.target.value;
        try {
          const result = await api('/api/settings', { method: 'POST', body: { settings: { uiTheme } } });
          state.settings = result.settings || { ...state.settings, uiTheme };
          applyTheme();
          showToast('已更新外观主题');
        } catch (err) {
          showToast(`保存外观主题失败：${err.message}`);
        }
        await pollState(true);
      });
      document.getElementById('set-dock')?.addEventListener('change', async (e) => {
        const capsuleDockMode = e.target.value;
        try {
          const result = await api('/api/settings', { method: 'POST', body: { settings: { capsuleDockMode, enableWindowOverlay: capsuleDockMode !== 'sidebar' } } });
          if (result.settings) state.settings = result.settings;
          updateAccessBanner();
          showToast('已更新悬浮胶囊停靠位置');
          await pollState(true);
        } catch (err) {
          e.target.value = !isGlobalOverlayEnabled() ? 'sidebar' : (state.settings?.capsuleDockMode === 'composer' ? 'composer' : 'dual');
          showToast(`保存停靠位置失败：${err.message}`);
        }
      });
      document.getElementById('set-autosync')?.addEventListener('change', async (e) => {
        try {
          await api('/api/settings', { method: 'POST', body: { settings: { syncToConfigToml: Boolean(e.target.checked) } } });
          showToast('已更新全局同步开关');
          await pollState(true);
        } catch (err) {
          e.target.checked = Boolean(state.settings?.syncToConfigToml);
          showToast(`保存全局同步失败：${err.message}`);
        }
      });
      document.getElementById('set-save-timeouts')?.addEventListener('click', async (e) => {
        const button = e.currentTarget;
        if (button.disabled) return;
        const readNum = (id, fallback) => {
          const raw = document.getElementById(id)?.value;
          if (raw === '' || raw === undefined || raw === null) return fallback;
          const n = Number(raw);
          return Number.isFinite(n) ? n : fallback;
        };
        const waitSec = readNum('set-wait', 90);
        const idleSec = readNum('set-idle', 0);
        const maxSec = readNum('set-max', 0);
        button.disabled = true;
        try {
          await api('/api/settings', { method: 'POST', body: { settings: { defaultWaitSec: waitSec, idleTimeoutSec: idleSec, maxRuntimeSec: maxSec } } });
          showToast(maxSec <= 0 ? '超时参数已保存（任务总时长：不限制）' : '超时参数已保存');
          await pollState(true);
        } catch (err) {
          showToast(`保存超时参数失败：${err.message}`);
        } finally {
          button.disabled = false;
        }
      });
      bindThreadEvents(threads);
    })) lastDynamicSig = sig;
  }
}

function selectJob(jobId) {
  if (!jobId) return;
  manualSelectedJobId = jobId;
  renderActiveTab(true);
}

async function pollState(forceRender = false) {
  if (currentPoll && !forceRender) return;
  const poll = Symbol();
  currentPoll = poll;
  const cid = getCurrentConvId();
  const tab = activeTab;
  lastPollStartedAt = Date.now();
  lastPollConversationId = cid;
  try {
    const qs = new URLSearchParams({ limit: '120' });
    if (cid) qs.set('conversationId', cid);
    if (cid && cachedWorkspacePath) qs.set('workspacePath', cachedWorkspacePath);
    if (tab === 'monitor') qs.set('view', 'monitor');
    if (tab === 'history' && historySearch) qs.set('search', historySearch);
    if (tab === 'history' && historyModel) qs.set('model', historyModel);
    const next = await api(`/api/state?${qs}`);
    if (currentPoll !== poll) return;
    if (cid !== getCurrentConvId() || tab !== activeTab) {
      void pollState(true);
      return;
    }
    if (!next || typeof next !== 'object' || !Object.keys(next).length) throw new Error('状态响应无效。');
    pollFailures = 0;
    if ((state.conversationId || '') !== cid) {
      const connectionButton = document.getElementById('btn-test-conn');
      connectionButton?.classList.remove('is-ok', 'is-warn', 'is-err');
      connectionButton?.setAttribute('title', '测试 StepCode CLI 与 API 连接');
      activeSelectEl = null;
      if (document.activeElement?.tagName === 'SELECT') document.activeElement.blur();
      selectGraceUntil = 0;
      manualSelectedJobId = null;
      inspectorDetail = null;
      detailRequestKey = '';
      steerDraft = '';
      threadPreview = null;
      forkedThreadId = '';
      if (!cid) historyScope = 'grouped';
      forceRender = true;
    }
    state = next;
    applyTheme();
    updateAccessBanner();
    updateTopSub();
    renderActiveTab(forceRender);
  } catch {
    if (currentPoll === poll) {
      pollFailures++;
      if (pollFailures >= 2) updateTopSub();
    }
  } finally {
    if (currentPoll === poll) currentPoll = null;
  }
}

mountShell();
void pollState(true);
setInterval(() => {
  if (document.visibilityState === 'hidden') return;
  const busy = state.activeJobs?.length || state.conversationActiveJobs?.length;
  if (document.visibilityState === 'visible' && !busy && !pollFailures && lastPollConversationId === getCurrentConvId()
      && Date.now() - lastPollStartedAt < IDLE_POLL_MS) return;
  void pollState(false);
}, LIVE_POLL_MS);
document.addEventListener?.('visibilitychange', () => {
  if (document.visibilityState === 'visible') void pollState(true);
});
})();
