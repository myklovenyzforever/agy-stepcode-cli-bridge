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
let pollTimer = null;
let currentPoll = null;
let refreshingQuota = false;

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
  if (activeSelectEl && el.contains(activeSelectEl)) return true;
  const act = document.activeElement;
  if (performance.now() < selectGraceUntil && el.contains(act)) return true;
  try {
    return Boolean(el.querySelector('select:open'));
  } catch {
    return Boolean(act && el.contains(act) && act.tagName === 'SELECT');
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

function primaryScrollBoxes() {
  const boxes = Array.from(document.querySelectorAll?.('[data-scroll-key^="reply-pre:"]') || []);
  if (activeTab === 'history' && !manualSelectedJobId) {
    const list = document.getElementById('hist-list-slot');
    if (list) boxes.push(list);
  }
  return boxes.filter((box) => box.clientHeight > 0);
}

function updateScrollBottomButton() {
  const button = document.getElementById('btn-scroll-bottom');
  if (!button) return;
  button.hidden = isNearBottom(pageScroller(), 64) &&
    primaryScrollBoxes().every((box) => isNearBottom(box, 48));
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

function patchSlotHtml(slotEl, html, onBound) {
  if (!slotEl || isSelectBusyInside(slotEl)) return false;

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
  const focusId = prevFocus && slotEl.contains(prevFocus) ? prevFocus.id : '';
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
  if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
  return data;
}

async function updateAccessApi(accessPayload) {
  try {
    return await api('/api/access', { method: 'POST', body: accessPayload });
  } catch (err) {
    if (String(err?.message || '').includes('404')) {
      return api('/api/settings', { method: 'POST', body: { access: accessPayload } });
    }
    throw err;
  }
}

async function copyText(text) {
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
  document.documentElement?.setAttribute?.('data-cb-theme', mode);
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

function mountShell() {
  applyTheme();
  rootEl.innerHTML = `
    <header class="topbar">
      <div class="brand">
        <img src="/logo.svg" width="30" height="30" alt="StepFun" style="flex-shrink:0;background:transparent;border:none;" />
        <button type="button" class="conn-bolt-btn" id="btn-test-conn" title="测试 StepCode CLI 与 API 连接" aria-label="测试连接" aria-busy="false">
          <svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true">
            <path d="M9.2 1.2L3.3 8.9h4.1l-.6 5.9 5.9-7.7H8.6l.6-5.9z"/>
          </svg>
        </button>
        <div class="brand-text">
          <h1>AGY-StepCode-Bridge</h1>
          <div class="sub" id="top-sub">正在连接本地 StepCode RPC...</div>
        </div>
      </div>
      <div class="row">
        <nav class="tabs" id="tab-nav">
          <button type="button" class="tab-btn active" data-tab="monitor">实时监控</button>
          <button type="button" class="tab-btn" data-tab="history">调用记录</button>
          <button type="button" class="tab-btn" data-tab="settings">模型设置</button>
        </nav>
        <button type="button" class="btn" id="btn-refresh-top">刷新</button>
      </div>
    </header>
    <section class="access-banner" id="access-banner"></section>
    <main id="tab-content"></main>
    <button type="button" class="scroll-bottom-fab" id="btn-scroll-bottom" hidden aria-label="一键下滑到底" title="一键下滑到最底部查看最新进度与回复">↓ 一键到底</button>
    <div class="toast" id="toast-box" hidden></div>
  `;

  updateAccessBanner();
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
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  button.classList.remove('is-ok', 'is-err');
  button.classList.add('is-testing');
  try {
    const result = await api('/api/test-connection', { method: 'POST', body: { conversationId: cid || undefined } });
    if (result.ok !== true) throw new Error(result.error || '连接测试未返回结果。');
    if (cid === getCurrentConvId()) {
      if (result.quota) state.quota = result.quota;
      state.diagnostics = { ...state.diagnostics, connected: result.rpcConnected };
      updateTopSub();
      renderActiveTab();
    }
    await pollState(true);
    if (cid === getCurrentConvId()) {
      button.classList.add('is-ok');
      showToast(`⚡ ${result.message || '连接正常'}`);
    }
  } catch (err) {
    if (cid === getCurrentConvId()) {
      button.classList.add('is-err');
      showToast(`⚡ 连接失败：${err.message}`);
    }
  } finally {
    button.classList.remove('is-testing');
    button.setAttribute('aria-busy', 'false');
    button.disabled = false;
  }
}

function switchTab(tab) {
  const refreshHistory = tab === 'history' || activeTab === 'history';
  if (tab !== activeTab) {
    followBottom = false;
    lastScrollTops.delete(pageScroller());
  }
  activeTab = tab;
  for (const btn of document.querySelectorAll?.('.tab-btn') || []) {
    btn.classList.toggle('active', btn.getAttribute('data-tab') === tab);
  }
  lastDynamicSig = '';
  renderActiveTab(true);
  updateScrollBottomButton();
  if (refreshHistory) void pollState(true);
}

function currentAccess(cid) {
  if (cid && state.stepcodeAccess?.conversationId === cid) return state.stepcodeAccess.enabled;
  return state.conversationStates?.[cid]?.enabled ?? state.settings?.defaultStepCodeEnabled;
}

function applyConfigResponse(res, cid) {
  if (cid !== getCurrentConvId()) return false;
  if (res.conversationState && state.conversationState?.conversationId === cid &&
      res.conversationState.updatedAt < state.conversationState.updatedAt) return false;
  currentPoll = null; // Discard snapshots started before the write was acknowledged.
  for (const key of ['settings', 'conversationStates', 'conversationState', 'stepcodeAccess', 'effectiveDefaults', 'configDefaults']) {
    if (res[key] !== undefined) state[key] = res[key];
  }
  return true;
}

function updateAccessBanner() {
  const el = document.getElementById('access-banner');
  if (!el) return;
  const cid = getCurrentConvId();
  const isOn = Boolean(cid && currentAccess(cid));
  const sig = `${isOn ? '1' : '0'}|${cid}`;
  if (sig === lastAccessSig && el.firstChild) return;
  lastAccessSig = sig;
  el.className = `access-banner ${isOn ? 'is-on' : 'is-off'}`;
  el.innerHTML = `
    <div>
      <div class="access-title">
        <span>当前对话调用 StepCode 开关</span>
        <span class="badge ${isOn ? 'ok' : 'fail'}">${isOn ? '已开启 · 可调用' : '已关闭 · 已拦截'}</span>
        ${cid ? `<code style="font-size:11px;">对话 #${esc(cid.slice(0, 8))}</code>` : '<span class="muted">等待对话标识</span>'}
      </div>
      <div class="access-desc">
        ${isOn
          ? '允许当前对话向 StepCode 提交任务。关闭开关会中止该对话正在执行的任务。'
          : '当前对话的 StepCode 调用已关闭。'}
      </div>
    </div>
    <button type="button" class="switch-btn ${isOn ? 'is-on' : 'is-off'}" id="btn-toggle-stepcode" ${cid ? '' : 'disabled'}>
      <span class="switch-track"><span class="switch-knob"></span></span>
      <span>${isOn ? '已开启 · 点此关闭' : '已关闭 · 点此开启'}</span>
    </button>
  `;
  document.getElementById('btn-toggle-stepcode')?.addEventListener('click', async () => {
    const target = getCurrentConvId();
    if (!target) return;
    const nextEnabled = !currentAccess(target);
    try {
      const res = await updateAccessApi({ conversationId: target, enabled: nextEnabled });
      if (!applyConfigResponse(res, target)) return;
      updateAccessBanner();
      updateTopSub();
      showToast(nextEnabled ? '当前对话已允许调用 StepCode' : '已关闭：当前对话已禁止调用 StepCode');
    } catch (err) {
      showToast(`开关切换失败: ${err.message}`);
    }
  });
}

function updateTopSub() {
  const el = document.getElementById('top-sub');
  if (!el) return;
  const eff = state.effectiveDefaults || {};
  const cid = getCurrentConvId();
  const activeJobs = cid && cid === state.conversationId ? state.conversationActiveJobs || [] : [];
  const activeCount = activeJobs.length;
  const liveTokPerSec = Math.max(0, ...activeJobs.map((job) => Number(jobSpeed(job).liveTokPerSec) || 0));
  const connected = state.diagnostics?.connected ? 'RPC 已连接' : '待唤醒 (按需连接)';
  const accessTxt = !cid ? '等待对话标识' : currentAccess(cid) ? '当前对话已开' : '当前对话已关';
  const runText = activeCount > 0
    ? `运行中 ${activeCount} 项${liveTokPerSec > 0 ? ` · ⚡ ${fmtTokPerSec(liveTokPerSec)} tok/s` : ''}`
    : '空闲';
  el.textContent = `${accessTxt} · ${connected} · ${eff.model || '默认'} / ${eff.reasoningEffort || '默认'} · ${runText}`;
}

const sandboxChoices = [
  ['read-only', '只读安全 (read-only)'],
  ['workspace-write', '代码写入 (workspace-write)'],
  ['danger-full-access', '完全放行 (danger-full-access)'],
];

function modelValue(m) {
  return m.provider && m.provider !== state.configDefaults?.defaultProvider ? m.fullId : m.id;
}

function modelOptions(selected) {
  const models = [...(state.models || [])];
  if (selected && !models.some((m) => modelValue(m) === selected || m.fullId === selected)) models.push({ id: selected });
  return models.map((m) => {
    const value = modelValue(m);
    const label = value === m.id ? m.displayName || m.id : m.fullId;
    return `<option value="${esc(value)}" ${value === selected || m.fullId === selected ? 'selected' : ''}>${esc(label)}${m.contextWindow ? ` (${Math.round(m.contextWindow / 1000)}k)` : ''}</option>`;
  }).join('');
}

function effortOptions(model, selected) {
  const meta = state.models?.find((m) => m.fullId === model || modelValue(m) === model);
  const levels = meta?.supportedReasoningEfforts || ['off','minimal','low','medium','high','xhigh','max'];
  return [...levels].reverse().map((level) =>
    `<option value="${esc(level)}" ${level === selected ? 'selected' : ''}>${esc(level)}${meta?.defaultReasoningEffort === level ? ' (模型默认)' : ''}</option>`).join('');
}

function panelConfig(cid) {
  if (cid) return state.conversationState?.conversationId === cid ? state.conversationState : state.conversationStates?.[cid] || {};
  const s = state.settings || {};
  return { model: s.defaultModel, reasoningEffort: s.defaultReasoningEffort, sandbox: s.defaultSandbox, uiLockOverride: s.defaultUiLockOverride };
}

function renderControlBarHtml() {
  const cid = getCurrentConvId();
  const settings = state.settings || {};
  const conv = panelConfig(cid);
  const eff = conv.effectiveDefaults || (cid === state.conversationId ? state.effectiveDefaults : {}) || {};
  const defaultModel = (cid && settings.defaultModel) || state.configDefaults?.model || 'auto';
  const defaultEffort = (cid && settings.defaultReasoningEffort) || state.configDefaults?.defaultThinkingLevel || 'auto';
  const sandbox = conv.sandbox || eff.sandbox || settings.defaultSandbox || 'workspace-write';
  const locked = (typeof conv.uiLockOverride === 'boolean' ? conv.uiLockOverride : settings.defaultUiLockOverride) !== false;

  return `
    <section class="card">
      <div class="card-head">
        <div class="row"><span class="card-title">当前对话模型与思考档位</span>
          <span class="badge">${cid ? `对话 #${esc(cid.slice(0, 8))} 独立配置` : '全局默认配置'}</span>
        </div>
        <div class="row">
          <label class="row muted" style="cursor:pointer;">
            <input type="checkbox" id="wb-chk-lock" ${locked ? 'checked' : ''} style="width:auto;" />
            <span>UI 选择优先覆盖</span>
          </label>
          ${cid ? '<button type="button" class="btn" id="wb-set-default">设为新对话默认</button>' : ''}
          <button type="button" class="btn" id="wb-sync-toml">同步到 config.toml</button>
        </div>
      </div>
      <div class="grid-2">
        <div>
          <div class="muted" style="margin-bottom:4px;">当前模型（下一次调度自动采用）</div>
          <select id="wb-model-sel">
            <option value="">默认 (${esc(defaultModel)})</option>
            ${modelOptions(conv.model)}
          </select>
        </div>
        <div>
          <div class="muted" style="margin-bottom:4px;">思考档位 (Thinking Level)</div>
          <select id="wb-effort-sel">
            <option value="">默认 (${esc(defaultEffort)})</option>
            ${effortOptions(conv.model || defaultModel, conv.reasoningEffort)}
          </select>
        </div>
      </div>
      <div class="muted">代码模式的两个可写选项都使用 StepCode full-access 权限。</div>
      <div class="row" style="justify-content:space-between;">
        <div class="chips" id="wb-sandbox-chips">
          ${sandboxChoices.map(([sb, lbl]) => `
            <button type="button" class="chip ${sandbox === sb ? 'active' : ''}" data-sandbox="${sb}">${lbl}</button>
          `).join('')}
          ${cid && conv.sandbox ? '<button type="button" class="chip" data-sandbox="">跟随默认沙盒</button>' : ''}
        </div>
        <div class="row">
          <span class="muted">${renderQuotaInlineHtml()}</span>
          <button type="button" class="btn" id="wb-refresh-quota" style="padding:2px 8px;font-size:11.5px;" title="立即刷新剩余额度">↻ 刷新额度</button>
        </div>
      </div>
    </section>
  `;
}

function renderQuotaInlineHtml() {
  const q = state.quota;
  if (!q?.available) return q?.pending ? '正在查询额度' : '暂无费用额度';
  if (q.unlimited) return 'Unlimited';
  const percent = q.primary?.remainingPercent;
  const balance = Number.isFinite(q.remaining) ? esc(money(q.remaining, q.currency || 'CNY')) : '';
  return [percent != null ? `余 ${Number(percent)}%` : '', balance].filter(Boolean).join(' · ') || '暂无费用额度';
}

function money(value, currency) {
  try { return new Intl.NumberFormat('zh-CN', { style: 'currency', currency, maximumFractionDigits: 4 }).format(value); }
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
  const fromHeader = event.currentTarget.id === 'btn-refresh-top';
  refreshingQuota = true;
  updateQuotaRefreshButtons();
  try {
    const result = await api('/api/refresh', { method: 'POST', body: { conversationId: cid || undefined } });
    if (cid === getCurrentConvId() && result.quota) {
      state.quota = result.quota;
      renderActiveTab();
    }
    await pollState(true);
    if (cid !== getCurrentConvId()) return;
    if (result.quota?.error) showToast(result.quota.error);
    else if (!fromHeader && !result.quota?.available) showToast('当前费用端点未提供额度');
    else showToast(fromHeader ? '已更新模型、思考档位与额度' : '已刷新最新费用额度');
  } catch (err) {
    if (cid === getCurrentConvId()) showToast(`刷新失败：${err.message}`);
  } finally {
    refreshingQuota = false;
    updateQuotaRefreshButtons();
  }
}

function renderQuotaCardHtml() {
  const q = state.quota || {};
  const rem = Number(q.primary?.remainingPercent) || 0;
  const quotaCachePercent = q.cacheReadTokens != null && Number(q.totalTokens) > 0
    ? fmtCachePercent(Number(q.cacheReadTokens) / Number(q.totalTokens) * 100)
    : '';
  const stats = [
    ['调用', q.totalCalls, ''], ['Tokens', q.totalTokens, ''], ['推理 Tokens', q.reasoningTokens, ''],
    ['缓存读取', q.cacheReadTokens, quotaCachePercent ? ` (${esc(quotaCachePercent)})` : ''],
  ];
  return `<section class="card">
    <div class="card-head"><span class="card-title">费用与额度</span><button class="btn" type="button" id="refresh-quota">刷新额度</button></div>
    ${q.available ? `<div class="quota-balance"><strong>${q.unlimited ? 'Unlimited' : rem + '%'}</strong>
      <span>${q.unlimited ? '已用 ' + esc(money(q.used, q.currency)) : esc(money(q.remaining, q.currency)) + ' / ' + esc(money(q.total, q.currency))}</span></div>
      <div class="q-bar"><div class="q-fill" style="width:${rem}%"></div></div>
      <div class="quota-stats">${stats.filter(([,v]) => v != null).map(([label,v,suffix]) => `<span>${label} <b>${Number(v).toLocaleString('zh-CN')}</b>${suffix}</span>`).join('')}</div>
      ${q.poolName ? `<div class="muted">${esc(q.poolName)} · ${esc(q.periodKey || 'total')}</div>` : ''}` :
      `<div class="muted">${esc(q.error || (q.pending ? '正在查询费用端点…' : '当前费用端点未提供额度。'))}</div>`}
  </section>`;
}

function renderProviderCard() {
  const p = state.providerConfig || {};
  return `<details class="card" id="provider-card" data-detail-key="provider-config" ${isDetailOpen('provider-config') ? 'open' : ''}>
    <summary class="card-title">API 与端点配置</summary>
    <form id="provider-form" class="provider-form" autocomplete="off">
      <div class="grid-2"><label>Provider<input name="provider" required type="text" value="${esc(p.provider || 'stepfun')}" /></label>
      <label>模型 ID<input name="modelId" required type="text" value="${esc(p.modelId || 'step-5')}" /></label></div>
      <label>API 地址<input type="url" name="baseUrl" required value="${esc(p.baseUrl || '')}" /></label>
      <label>API 密钥<input type="password" name="apiKey" autocomplete="new-password" placeholder="${esc(p.maskedApiKey || '尚未设置')}" /></label>
      <span class="muted">留空保留现有密钥。</span>
      <label>费用端点（可选）<input type="url" name="costApiUrl" value="${esc(p.costApiUrl || '')}" placeholder="默认同源 /desk/v2/open/cost" /></label>
      <button class="btn btn-primary" type="submit">保存并启用配置</button>
    </form></details>`;
}

function bindProviderForm() {
  document.getElementById('provider-form')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const submit = form.querySelector('button');
    const data = Object.fromEntries(new FormData(form));
    if (!data.apiKey) delete data.apiKey;
    submit.disabled = true;
    try {
      await api('/api/provider-config', { method: 'POST', body: data });
      form.elements.apiKey.value = '';
      await pollState(true);
      showToast('端点已保存，新任务将使用更新后的配置。');
    } catch (err) { showToast(err.message); }
    finally { submit.disabled = false; }
  });
}

function renderJobInspectorHtml(job, emptyMessage) {
  if (!job) {
    return `<section class="card"><div class="muted">${esc(emptyMessage)}</div></section>`;
  }

  const phaseZhMap = {
    starting: '准备中',
    streaming: '实时输出',
    connecting: '连接服务中',
    starting_thread: '创建会话中',
    resuming_thread: '恢复会话中',
    running_turn: '启动任务中',
    thinking: '思考推理中',
    running_command: '运行命令中',
    editing_files: '修改文件中',
    responding: '生成回复中',
    completed: '已完成',
    cancelled: '已中止',
    failed: '已失败',
    interrupted: '已中断',
  };

  const badgeCls = job.status === 'running' ? 'run' : job.status === 'completed' ? 'ok' : 'fail';
  const statusZh = job.status === 'running' ? '执行中' : job.status === 'completed' ? '已完成' : job.status === 'cancelled' ? '已中止' : '失败';
  const phaseZh = phaseZhMap[job.phase] || job.phase || statusZh;
  const replyText = job.responseText || job.liveText || job.error || '等待 StepCode 响应...';
  const tu = job.tokenUsage;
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
    const key = `step:${job.jobId}:${step.key || index}`;
    const detail = [step.command, step.detail].filter(Boolean).join('\n');
    const time = new Date(step.ts).toLocaleTimeString('zh-CN');
    const title = `<span class="tl-title-prose">${esc(step.label || step.kind)}</span><span class="muted">${esc(time)}</span>`;
    if (!detail) return `<div class="tl-note">${title}</div>`;
    return `<details class="tl-card" data-detail-key="${esc(key)}" ${isDetailOpen(key) ? 'open' : ''}>
      <summary><span class="tl-dot ${step.status === 'running' ? 'running' : step.status === 'failed' ? 'failed' : ''}"></span>${title}<span class="tl-chevron">›</span></summary>
      <div class="tl-card-body"><pre class="tl-code" data-scroll-key="${esc(key)}">${esc(detail)}</pre></div></details>`;
  });
  const promptKey = `prompt:${job.jobId}`;
  const timelineKey = `timeline:${job.jobId}`;
  const reasoningKey = `reasoning:${job.jobId}`;
  const diffKey = `diff:${job.jobId}`;
  const summaryStats = `${rawSteps.length} 条记录`;

  const badgeText = statusZh === phaseZh ? statusZh : `${statusZh} · ${phaseZh}`;
  return `
    <section class="card">
      <div class="card-head">
        <div class="row">
          <span class="badge ${badgeCls}">${esc(badgeText)}</span>
          <strong>${esc(job.model || 'default')} · ${esc(job.reasoningEffort || 'default')}</strong>
          <span class="muted">${esc(job.sandbox || '')} · ${fmtDur(job.durationMs)}${speedText ? ` · <span class="speed-metric">${esc(speedText)}</span>` : ''}</span>
        </div>
        <div class="row">
          <button type="button" class="btn" id="btn-copy-prompt">复制 Prompt</button>
          <button type="button" class="btn" id="btn-copy-reply">复制回复</button>
          <button type="button" class="btn" id="btn-inspector-bottom" title="一键下滑到最新执行步骤与最终回复">↓ 到底部</button>
          ${job.status === 'running' ? `<button type="button" class="btn btn-danger" id="btn-job-cancel" data-id="${esc(job.jobId)}">中止任务</button>` : ''}
        </div>
      </div>

      <div class="muted">
        工作目录：<code>${esc(job.cwd || '-')}</code> · 会话线程：<code>${esc(job.threadId || '生成中')}</code>
        ${tu ? ` · <span class="token-usage" title="${esc(tokenTitle)}">Tokens: 输入 ${tokenSummary.totalInputTokens} (缓存 ${esc(fmtCachePercent(tokenSummary.cacheHitPercent))}) / 输出 ${tokenSummary.outputTokens} · 总计 ${tokenSummary.totalTokens}${avgTokPerSec > 0 ? ` · ⚡ 均速 ${fmtTokPerSec(avgTokPerSec, true)} tok/s` : ''}</span>` : ''}
      </div>

      ${job.status === 'running' ? `
        <div class="row">
          <input type="text" id="wb-steer-input" value="${esc(steerDraft)}" placeholder="向运行中的 StepCode 实时追加纠偏指令 (Steer)..." style="flex:1;" />
          <button type="button" class="btn btn-primary" id="wb-steer-send" data-id="${esc(job.jobId)}">发送纠偏</button>
        </div>
      ` : ''}

      <details class="tl-acc" data-detail-key="${esc(promptKey)}" ${isDetailOpen(promptKey, false) ? 'open' : ''}>
        <summary>
          <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">
            📋 提示词原文 (${promptText.length} 字) · <span class="muted">${esc(promptPreview)}</span>
          </span>
          <span class="tl-chevron">›</span>
        </summary>
        <div class="tl-acc-body">
          <pre class="pre-box" style="max-height:240px;margin:0;" data-scroll-key="prompt-pre:${esc(job.jobId)}">${esc(promptText)}</pre>
        </div>
      </details>

      ${timelineBlocks.length > 0 ? `
        <details class="tl-acc" data-detail-key="${esc(timelineKey)}" ${isDetailOpen(timelineKey, true) ? 'open' : ''}>
          <summary>
            <div class="row">
              <span class="tl-dot ${job.status === 'running' ? 'running' : job.status === 'completed' ? '' : 'failed'}"></span>
              <span>${job.status === 'running' ? `正在执行 · ${esc(phaseZh)} ${fmtDur(job.durationMs)}` : `执行过程与命令摘要 · ${fmtDur(job.durationMs)}`}</span>
              <span class="muted">${esc(summaryStats)}</span>
            </div>
            <span class="tl-chevron">›</span>
          </summary>
          <div class="tl-acc-body">
            <div class="tl-list">
              ${timelineBlocks.join('')}
              ${job.status === 'running' && job.liveText ? `
                <div class="tl-msg">
                  <div class="tl-msg-head"><span>💬 StepCode 实时输出中...</span></div>
                  <div class="tl-msg-body">${esc(job.liveText)}</div>
                </div>
              ` : ''}
            </div>
          </div>
        </details>
      ` : ''}

      ${job.reasoningBuffer ? `
        <details class="tl-acc" data-detail-key="${esc(reasoningKey)}" ${isDetailOpen(reasoningKey, false) ? 'open' : ''}>
          <summary>
            <span>🧠 完整推理思考原文 (${job.reasoningBuffer.length} 字)</span>
            <span class="tl-chevron">›</span>
          </summary>
          <div class="tl-acc-body">
            <pre class="pre-box" style="max-height:260px;margin:0;" data-scroll-key="reasoning-pre:${esc(job.jobId)}">${esc(job.reasoningBuffer)}</pre>
          </div>
        </details>
      ` : ''}

      ${(job.changedFiles && job.changedFiles.length) || job.diffStat ? `
        <details class="tl-acc" data-detail-key="${esc(diffKey)}" ${isDetailOpen(diffKey, true) ? 'open' : ''}>
          <summary>
            <span>Git 工作区差异 (${(job.changedFiles || []).length} 个文件)</span>
            <span class="tl-chevron">›</span>
          </summary>
          <div class="tl-acc-body">
            <pre class="pre-box" style="max-height:180px;margin:0;" data-scroll-key="diff-pre:${esc(job.jobId)}">${esc((job.changedFiles || []).map((f) => `${f.status || 'M'} ${f.path}`).join('\n') + (job.diffStat ? `\n\n${job.diffStat}` : '') + (job.diffText ? `\n\n${job.diffText}` : ''))}</pre>
          </div>
        </details>
      ` : ''}

      <details class="tl-acc" data-detail-key="reply:${esc(job.jobId)}" ${isDetailOpen("reply:" + job.jobId, true) ? "open" : ""}>
        <summary>完整回复 (${replyText.length} 字)</summary>
        <div class="pre-box" data-scroll-key="reply-pre:${esc(job.jobId)}">${esc(replyText)}</div>
      </details>
      ${job.error ? `<div class="muted">${esc(job.error)}</div>` : ''}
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
  document.getElementById('wb-chk-lock')?.addEventListener('change', (e) => {
    void savePatch({ uiLockOverride: Boolean(e.target.checked) });
  });
  document.getElementById('wb-set-default')?.addEventListener('click', () => {
    const cid = getCurrentConvId();
    if (!cid || state.conversationState?.conversationId !== cid) return;
    const conv = state.conversationState;
    void savePatch({
      model: conv.model, reasoningEffort: conv.reasoningEffort,
      sandbox: conv.sandbox || state.effectiveDefaults?.sandbox,
      uiLockOverride: conv.uiLockOverride ?? state.settings.defaultUiLockOverride,
    }, true);
  });
  document.getElementById('wb-sync-toml')?.addEventListener('click', async () => {
    const cid = getCurrentConvId();
    try {
      const res = await api('/api/sync-config', { method: 'POST', body: { conversationId: cid || undefined } });
      if (res.configDefaults) state.configDefaults = res.configDefaults;
      showToast(res.synced ? (cid ? '已将当前对话模型与档位写入 ~/.stepcode/config.toml' : '已将默认配置写入 ~/.stepcode/config.toml') : '没有可写入的模型或档位');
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
  document.getElementById('btn-inspector-bottom')?.addEventListener?.('click', scrollToBottom);
  document.getElementById('btn-copy-prompt')?.addEventListener('click', () => {
    void copyText(job?.prompt || job?.promptPreview || '');
  });
  document.getElementById('btn-copy-reply')?.addEventListener('click', () => {
    void copyText(job?.responseText || job?.liveText || '');
  });
  document.getElementById('btn-job-cancel')?.addEventListener('click', async (e) => {
    const id = e.target.getAttribute('data-id');
    if (!id) return;
    try {
      await api('/api/cancel', { method: 'POST', body: { jobId: id, conversationId: getCurrentConvId() } });
      showToast('已发送中止指令');
      await pollState(true);
    } catch (err) { showToast(err.message); }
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
  const sig = JSON.stringify([key, record?.durationMs, record?.speed]);
  if (!force && sig === lastInspectorSig) return;
  const hasDetail = record && inspectorDetail?.jobId === record.jobId
    && inspectorDetail.conversationId === record.conversationId && inspectorDetail.status === record.status;
  const job = hasDetail ? { ...record, ...inspectorDetail, durationMs: record.durationMs } : record;
  if (patchSlotHtml(document.getElementById(slotId), renderJobInspectorHtml(job, emptyMessage), () => bindInspectorEvents(job))) {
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
  const badge = row.status === 'running' ? 'run' : row.status === 'completed' ? 'ok' : 'fail';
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
        <span class="badge ${badge}">${esc(row.status)} · ${fmtDur(row.durationMs)}${speedText}</span>
      </span>
      <span class="muted" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(row.promptPreview || '')}</span>
    </button>`;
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
      return `
        <details class="conv-group" data-detail-key="${esc(key)}" ${isDetailOpen(key, idx < 3 || cid === currentCid) ? 'open' : ''}>
          <summary class="conv-group-head">
            <strong>${esc(label)}</strong>
            ${cid === currentCid ? '<span class="badge ok">当前对话</span>' : ''}
            ${conv?.model || conv?.reasoningEffort ? `<span class="badge">${esc(model)} · ${esc(effort)}</span>` : ''}
            ${activeJobs.length ? `<span class="badge run">运行中 ${activeJobs.length}</span>` : ''}
            <span class="muted">${activeJobs.length + historyCount} 次调用</span>
          </summary>
          <div class="conv-group-body">${calls.map(renderHistoryCard).join('') || '<span class="muted">暂无调用记录</span>'}</div>
        </details>`;
    }).join('');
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
                <span class="badge run">${esc(j.phase)} · ${fmtDur(j.durationMs)}${Number(jobSpeed(j).liveTokPerSec) > 0 ? ` · ⚡ ${fmtTokPerSec(jobSpeed(j).liveTokPerSec)} tok/s` : ''}</span>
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
    if (container.getAttribute('data-layout') !== 'history' || container.getAttribute('data-history-cid') !== cid) {
      lastHistListSig = '';
      lastInspectorSig = '';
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
              <input type="text" id="hist-search" aria-label="搜索调用记录" value="${esc(historySearch)}" placeholder="搜索提示词、回复或目录..." />
              <select id="hist-scope" aria-label="对话范围">
                <option value="grouped" ${historyScope === 'grouped' ? 'selected' : ''}>按 AGY 对话自动归类（全部）</option>
                <option value="current" ${historyScope === 'current' ? 'selected' : ''} ${cid ? '' : 'disabled'}>仅当前 AGY 对话</option>
              </select>
              <select id="hist-model" aria-label="模型筛选">
                <option value="">全部模型</option>
                ${(state.models || []).map((m) => `<option value="${esc(m.id)}" ${historyModel === m.id ? 'selected' : ''}>${esc(m.displayName || m.id)}</option>`).join('')}
              </select>
            </div>
            <div id="hist-list-slot" data-scroll-key="history-list"></div>
          </section>
          <div id="hist-inspector-slot"></div>
        </div>
      `;
      document.getElementById('hist-search')?.addEventListener('input', (e) => {
        historySearch = e.target.value;
        void pollState(true);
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
      const clear = async (currentOnly) => {
        const target = getCurrentConvId();
        if (currentOnly && (!target || target !== cid)) return pollState(true);
        try {
          await api('/api/history/clear', { method: 'POST', body: currentOnly ? { conversationId: target } : {} });
          manualSelectedJobId = null;
          showToast(currentOnly ? '当前对话历史已清空' : '全部历史已清空');
          await pollState(true);
        } catch (err) {
          showToast(`清空失败: ${err.message}`);
        }
      };
      document.getElementById('btn-clear-hist')?.addEventListener('click', () => clear(false));
      document.getElementById('btn-clear-conv')?.addEventListener('click', () => clear(true));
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
    const diag = state.diagnostics || {};
    const threads = (state.threads || []).filter((thread) => thread.conversationId === getCurrentConvId());
    const control = renderControlBarHtml();
    const sig = JSON.stringify({ activeTab, control, s, diag, threads, quota: state.quota, provider: state.providerConfig });
    if (!force && sig === lastDynamicSig) return;

    const html = `
      <div style="display:grid;gap:12px;">
        ${control}
        <section class="card">
          <div class="card-head"><span class="card-title">新对话默认模型与开关</span></div>
          <div class="grid-2 default-controls">
            <label class="row"><input type="checkbox" role="switch" id="set-default-stepcode" ${s.defaultStepCodeEnabled ? 'checked' : ''} />新对话默认开启 StepCode</label>
            <label>默认模型<select id="set-default-model">
              <option value="">跟随 config.toml (${esc(state.configDefaults?.model || 'auto')})</option>
              ${modelOptions(s.defaultModel)}
            </select></label>
            <label>默认思考档位<select id="set-default-effort">
              <option value="">跟随 config.toml (${esc(state.configDefaults?.defaultThinkingLevel || 'auto')})</option>
              ${effortOptions(s.defaultModel || state.configDefaults?.model, s.defaultReasoningEffort)}
            </select></label>
            <label>默认沙盒<select id="set-default-sandbox">
              ${sandboxChoices.map(([sb, label]) => `<option value="${sb}" ${s.defaultSandbox === sb ? 'selected' : ''}>${label}</option>`).join('')}
            </select></label>
          </div>
        </section>
        ${renderQuotaCardHtml()}
        ${renderProviderCard()}
        <section class="card">
          <div class="card-head"><span class="card-title">悬浮胶囊、超时策略与全局同步</span></div>
          <div class="grid-2">
            <div>
              <div class="muted">界面高对比配色方案</div>
              <select id="set-theme">
                <option value="auto" ${(s.uiTheme || 'auto') === 'auto' ? 'selected' : ''}>高对比自动（跟随宿主深浅）</option>
                <option value="dark" ${s.uiTheme === 'dark' ? 'selected' : ''}>护眼深色高对比</option>
                <option value="light" ${s.uiTheme === 'light' ? 'selected' : ''}>清晰浅色高对比</option>
              </select>
            </div>
            <div>
              <div class="muted">悬浮胶囊停靠位置</div>
              <select id="set-dock">
                <option value="dual" ${s.capsuleDockMode === 'dual' ? 'selected' : ''}>双栖：主窗口顶栏胶囊 + 右侧辅助栏</option>
                <option value="composer" ${s.capsuleDockMode === 'composer' ? 'selected' : ''}>输入栏：聊天输入框底部 + 右侧辅助栏</option>
                <option value="sidebar" ${s.capsuleDockMode === 'sidebar' ? 'selected' : ''}>仅右侧辅助栏（隐藏悬浮胶囊）</option>
              </select>
            </div>
            <div>
              <div class="muted">单次 MCP 前台等待窗口（秒，10~120 防宿主超时，不影响总时长）</div>
              <input type="number" id="set-wait" min="10" max="120" value="${esc(s.defaultWaitSec ?? 90)}" />
            </div>
            <div>
              <div class="muted">无事件卡死检测（秒，填 0 = 不限制；有输出时自动续期）</div>
              <input type="number" id="set-idle" min="0" max="86400" value="${esc(s.idleTimeoutSec ?? 0)}" />
            </div>
            <div>
              <div class="muted">单任务最大总时长（秒，填 0 = 不限总时长）</div>
              <input type="number" id="set-max" min="0" max="86400" value="${esc(s.maxRuntimeSec ?? 0)}" />
            </div>
          </div>
          <div class="row" style="justify-content:space-between;">
            <label class="row muted" style="cursor:pointer;">
              <input type="checkbox" id="set-autosync" ${s.syncToConfigToml ? 'checked' : ''} style="width:auto;" />
               <span>更改新对话默认模型或档位时同步写入 ~/.stepcode/config.toml</span>
            </label>
            <button type="button" class="btn btn-primary" id="set-save-timeouts">保存参数</button>
          </div>
        </section>

        <section class="card">
          <div class="card-head"><span class="card-title">活跃会话线程 (${threads.length})</span></div>
          <div style="display:grid;gap:6px;">
            ${threads.length === 0 ? '<div class="muted">暂无持久化会话线程</div>' : threads.map((t) => `
              <div class="list-item">
                <div class="row" style="justify-content:space-between;">
                  <code>${esc(t.threadId)}</code>
                  <div class="row">
                    <button type="button" class="btn" data-compact="${esc(t.threadId)}">压缩</button>
                    <button type="button" class="btn btn-danger" data-close-tid="${esc(t.threadId)}">关闭</button>
                  </div>
                </div>
                <div class="muted">${esc(t.model || '')} · ${esc(t.sandbox || '')} · ${esc(t.cwd || '')}</div>
              </div>
            `).join('')}
          </div>
        </section>

        <section class="card">
          <div class="card-head"><span class="card-title">本地运行诊断</span></div>
          <div class="pre-box" data-scroll-key="diag-pre">${esc(JSON.stringify({
            rpcConnected: diag.connected,
            rpcPid: diag.pid,
            stepcodeExecutable: diag.resolvedBin,
            workers: diag.workerCount,
            metadataError: diag.metadataError,
            configTomlDefaults: state.configDefaults,
          }, null, 2))}</div>
        </section>
      </div>
    `;
    const oldCard = container.querySelector('#provider-card');
    const providerVersion = JSON.stringify(state.providerConfig || {});
    if (patchSlotHtml(container, html, () => {
      bindControlBarEvents();
      const card = container.querySelector('#provider-card');
      if (oldCard && oldCard.dataset.version === providerVersion) card.replaceWith(oldCard);
      else { card.dataset.version = providerVersion; bindProviderForm(); }
      document.getElementById('refresh-quota')?.addEventListener('click', refreshPanelQuota);
      for (const [id, key] of Object.entries({
        'set-default-stepcode': 'defaultStepCodeEnabled', 'set-default-model': 'defaultModel',
        'set-default-effort': 'defaultReasoningEffort', 'set-default-sandbox': 'defaultSandbox',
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
          showToast('已更新高对比配色方案');
        } catch (err) {
          showToast(`保存配色失败：${err.message}`);
        }
        await pollState(true);
      });
      document.getElementById('set-dock')?.addEventListener('change', async (e) => {
        await api('/api/settings', { method: 'POST', body: { settings: { capsuleDockMode: e.target.value, enableWindowOverlay: e.target.value !== 'sidebar' } } });
        showToast('已更新悬浮胶囊停靠位置');
        await pollState(true);
      });
      document.getElementById('set-autosync')?.addEventListener('change', async (e) => {
        await api('/api/settings', { method: 'POST', body: { settings: { syncToConfigToml: Boolean(e.target.checked) } } });
        showToast('已更新全局同步开关');
      });
      document.getElementById('set-save-timeouts')?.addEventListener('click', async () => {
        const readNum = (id, fallback) => {
          const raw = document.getElementById(id)?.value;
          if (raw === '' || raw === undefined || raw === null) return fallback;
          const n = Number(raw);
          return Number.isFinite(n) ? n : fallback;
        };
        const waitSec = readNum('set-wait', 90);
        const idleSec = readNum('set-idle', 0);
        const maxSec = readNum('set-max', 0);
        await api('/api/settings', { method: 'POST', body: { settings: { defaultWaitSec: waitSec, idleTimeoutSec: idleSec, maxRuntimeSec: maxSec } } });
        showToast(maxSec <= 0 ? '超时参数已保存（任务总时长：不限制）' : '超时参数已保存');
        await pollState(true);
      });
      for (const b of container.querySelectorAll('[data-compact]')) {
        b.addEventListener('click', async () => {
          try {
            await api('/api/thread', { method: 'POST', body: { action: 'compact', conversationId: getCurrentConvId(), threadId: b.getAttribute('data-compact') } });
            showToast('会话上下文已压缩');
          } catch (err) { showToast(err.message); }
        });
      }
      for (const b of container.querySelectorAll('[data-close-tid]')) {
        b.addEventListener('click', async () => {
          await api('/api/thread', { method: 'POST', body: { action: 'close', conversationId: getCurrentConvId(), threadId: b.getAttribute('data-close-tid') } }).catch((err) => showToast(err.message));
          showToast('线程已归档关闭');
          await pollState(true);
        });
      }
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
  try {
    const qs = new URLSearchParams({ limit: '120' });
    const cid = getCurrentConvId();
    if (cid) qs.set('conversationId', cid);
    if (cid && cachedWorkspacePath) qs.set('workspacePath', cachedWorkspacePath);
    if (activeTab === 'history' && historySearch) qs.set('search', historySearch);
    if (activeTab === 'history' && historyModel) qs.set('model', historyModel);
    const next = await api(`/api/state?${qs}`);
    if (currentPoll !== poll) return;
    if (cid !== getCurrentConvId()) {
      void pollState(true);
      return;
    }
    if ((state.conversationId || '') !== cid) {
      document.getElementById('btn-test-conn')?.classList.remove('is-ok', 'is-err');
      activeSelectEl = null;
      if (document.activeElement?.tagName === 'SELECT') document.activeElement.blur();
      selectGraceUntil = 0;
      manualSelectedJobId = null;
      inspectorDetail = null;
      detailRequestKey = '';
      steerDraft = '';
      if (!cid) historyScope = 'grouped';
      forceRender = true;
    }
    state = next;
    applyTheme();
    updateAccessBanner();
    updateTopSub();
    renderActiveTab(forceRender);
  } catch {
    // ignore transient poll errors
  } finally {
    if (currentPoll === poll) currentPoll = null;
  }
}

mountShell();
void pollState(true);
pollTimer = setInterval(() => void pollState(false), 1600);
})();
