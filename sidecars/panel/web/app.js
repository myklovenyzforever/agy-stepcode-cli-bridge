(() => {
const NS = window.__StepCodePanel || {};
delete window.__StepCodePanel;
const {
  createStateSync, get, post, scopeKey, setText, uniqueId,
  createWorkbench, createHistory, createSettings, localCapsuleHidden
} = NS;

const $ = selector => document.querySelector(selector);
const tabs = [...document.querySelectorAll('[role=tab]')];
const scopeNames = { conversation: '当前对话', draft: '当前新建页草稿', all: '所有窗口' };
const sessionIds = new Map();
function localId(key, renew = false) {
  const storageKey = 'agy.stepcode.panel.' + key;
  if (!renew && sessionIds.has(key)) return sessionIds.get(key);
  let value;
  try { if (!renew) value = sessionStorage.getItem(storageKey); } catch { /* sandboxed webview */ }
  value ||= uniqueId();
  sessionIds.set(key, value);
  try { sessionStorage.setItem(storageKey, value); } catch { /* current mount still owns the ID */ }
  return value;
}

let scope, hostNotice, view = 'workbench', state = {}, models = [], modelRequest, accessRequest, undoAction, toastTimer;
let views, sync;
function readSearch() {
  return (typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' && window.__ANTIGRAVITY_SIDECAR_SEARCH__) || location.search || '';
}
function readScope() {
  const host = window.sidecar || {}, rawSearch = readSearch(), params = new URLSearchParams(rawSearch);
  let overlay;
  for (const frame of new Set([window.parent, window.top])) {
    try { overlay = frame.__AGYStepCodeBridgeOverlay?.getState?.(); } catch { /* isolated host frame */ }
    if (overlay) break;
  }
  const hostCid = 'conversationId' in host ? host.conversationId : overlay?.conversationId;
  // A live host notification supersedes the iframe's initial query until the iframe navigates.
  if (hostNotice && hostNotice.search !== rawSearch) hostNotice = null;
  const cid = hostNotice ? hostNotice.conversationId : params.get('conversationId') ?? hostCid;
  const conversationId = String(cid ?? '').trim() || null;
  const windowId = hostNotice?.windowId || params.get('windowId') || host.windowId || overlay?.windowId || localId('window');
  const draftId = conversationId ? null : hostNotice?.draftId || (!hostNotice && params.get('draftId')) ||
    ((!host.windowId || host.windowId === windowId) && host.draftId) ||
    (!overlay?.conversationId && overlay?.windowId === windowId && overlay.draftId) || localId('draft', Boolean(scope?.conversationId));
  return { conversationId, windowId, draftId };
}

function toast(message, undo) {
  clearTimeout(toastTimer);
  setText($('#toast-message'), message);
  undoAction = undo;
  $('#undo').hidden = !undo;
  $('#toast').hidden = false;
  function dismiss() {
    if ($('#toast').matches(':focus-within, :hover')) toastTimer = setTimeout(dismiss, 2000);
    else { $('#toast').hidden = true; undoAction = null; }
  }
  toastTimer = setTimeout(dismiss, undo ? 12000 : 4500);
}
async function run(control, operation) {
  if (checkScope() || control.getAttribute('aria-busy') === 'true') return;
  const owner = scope;
  control.setAttribute('aria-busy', 'true');
  try { return await operation(); }
  catch (error) { if (scope === owner) toast(error.message || '操作失败'); }
  finally { control.removeAttribute('aria-busy'); }
}
function commit(control, path, body, message) {
  return run(control, async () => {
    const owner = scope;
    await post(path, body);
    if (scope !== owner) return;
    toast(message);
    await sync.refresh();
  });
}
async function visibility(payload, owner, undo = false) {
  const result = await post('/api/capsule-visibility', payload);
  if (owner !== scope) return;
  const applied = result.appliedScope || payload.scope, label = scopeNames[applied];
  const action = (result.visible ?? payload.visible) ? '显示' : '隐藏';
  const note = action === '显示' && result.effectiveVisible === false ? '（所有窗口当前仅使用侧栏）' : '';
  toast((undo ? '已撤销，' : '已') + action + label + '的胶囊' + note,
    !undo && result.undoPayload ? () => visibility(result.undoPayload, owner, true) : null);
  await sync.refresh();
}
function capsule(control, visible, requestedScope) {
  const applied = requestedScope || (scope.conversationId ? 'conversation' : 'draft');
  const payload = applied === 'all' ? { scope: 'all', visible } : { ...scope, scope: applied, visible };
  return run(control, () => visibility(payload, scope));
}
$('#undo').onclick = () => { if (undoAction) void run($('#undo'), undoAction); };

function header() {
  const cid = scope.conversationId, title = cid ? state.conversationState?.title || window.sidecar?.conversationTitle || '当前对话' : '新建对话';
  setText($('#conversation-title'), title);
  $('#conversation-title').title = cid ? title + ' · #' + cid.slice(0, 8) : title;
  const armed = Boolean(!cid && (state.pendingToken || state.pendingRecord?.enabled || state.pendingNewConversationAccess));
  const on = cid ? Boolean(state.stepcodeAccess?.enabled) : armed;
  const access = $('#access');
  access.disabled = !state.stepcodeAccess || Boolean(accessRequest);
  access.setAttribute('aria-checked', String(on));
  access.setAttribute('aria-label', cid ? '当前对话 StepCode' : '预开启新对话 StepCode');
  setText($('#access-label'), armed ? '待首条消息生效' : on ? 'ON' : 'OFF');
  $('#cancel-arm').hidden = !armed;
  $('#cancel-arm').disabled = Boolean(accessRequest);
  const toggle = $('#toggle-capsule');
  toggle.disabled = !state.settings;
  setText(toggle, (localCapsuleHidden(state, scope) ? '显示' : '隐藏') + scopeNames[cid ? 'conversation' : 'draft'] + '胶囊');
}

function applyTheme() {
  const pref = state.settings?.uiTheme;
  if (pref === 'light' || pref === 'dark') document.documentElement.dataset.theme = pref;
  else {
    const root = document.documentElement;
    delete root.dataset.theme;
    if (getComputedStyle(root).getPropertyValue('--background').trim()) {
      const rgb = getComputedStyle(document.body).backgroundColor.match(/[\d.]+/g)?.map(Number);
      if (rgb?.length >= 3) root.dataset.hostScheme = rgb[0] * .299 + rgb[1] * .587 + rgb[2] * .114 > 140 ? 'light' : 'dark';
    } else delete root.dataset.hostScheme;
  }
}
async function loadModels() {
  if (models.length || modelRequest) return;
  const owner = scope, pending = get('/api/models', scope);
  modelRequest = pending;
  try {
    const catalog = await pending;
    if (scope === owner) { models = catalog.models || []; if (view === 'workbench') views.workbench.update(state); }
  } catch (error) { if (scope === owner) toast('模型目录读取失败。' + error.message); }
  finally { if (modelRequest === pending) modelRequest = null; }
}

const ctx = { get scope() { return scope; }, get view() { return view; }, get state() { return state; },
  get models() { return models; }, loadModels, toast, run, commit, capsule, refresh: () => sync.refresh(),
  isCurrent: owner => !checkScope() && owner === scope,
  async openHistory(record) {
    const owner = scope;
    await selectTab('history');
    if (scope === owner && view === 'history') views.history.open(record);
  },
  openJob(id) { views.workbench.select(id); void selectTab('workbench'); }
};

function mountViews() {
  views = { workbench: createWorkbench($('#workbench'), ctx), history: createHistory($('#history'), ctx),
    settings: createSettings($('#settings'), ctx) };
  for (const tab of tabs) document.getElementById(tab.getAttribute('aria-controls')).inert = true;
}
function receive(next) {
  if (checkScope() || next.stateVersion < state.stateVersion) return;
  state = next;
  if (next.models) models = next.models;
  applyTheme();
  header();
  document.getElementById(view).inert = false;
  views[view].update(next);
}
function checkScope() {
  const next = readScope();
  if (scopeKey(scope) === scopeKey(next)) return false;
  const previous = scope, pending = accessRequest || Promise.resolve(state);
  views.workbench.reset(); views.history.pause();
  scope = next;
  state = {}; models = []; modelRequest = accessRequest = null;
  $('#toast').hidden = true; undoAction = null;
  $('#more-actions')?.hidePopover?.();
  mountViews(); header();
  void sync.refresh();
  if (!previous.conversationId && next.conversationId && previous.windowId === next.windowId) {
    // Hosts with an isolated panel scope can claim their own draft on the first CID transition.
    void pending.then(async snapshot => {
      const token = snapshot?.pendingToken || snapshot?.pendingRecord?.token;
      if (!token || scope !== next) return;
      await post('/api/access', { ...previous, conversationId: next.conversationId, claimPending: true, pendingToken: token });
      if (scope === next) await sync.refresh();
    }).catch(error => {
      if (scope === next && !['PENDING_SCOPE_MISMATCH', 'CONVERSATION_ALREADY_EXISTS', 'PENDING_CLAIM_IN_PROGRESS'].includes(error.code)) toast(error.message);
    });
  }
  return true;
}
async function selectTab(name, focus = true) {
  if (name !== view) {
    views[view].pause?.();
    view = name;
  }
  for (const tab of tabs) {
    const id = tab.getAttribute('aria-controls'), selected = id === name;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    document.getElementById(id).hidden = !selected;
    if (focus && selected) tab.focus();
  }
  await sync.refresh();
}
for (const [i, tab] of tabs.entries()) {
  tab.onclick = () => selectTab(tab.getAttribute('aria-controls'));
  tab.onkeydown = event => {
    const index = { ArrowLeft: (i + tabs.length - 1) % tabs.length, ArrowRight: (i + 1) % tabs.length, Home: 0, End: tabs.length - 1 }[event.key];
    if (index == null) return;
    event.preventDefault();
    void selectTab(tabs[index].getAttribute('aria-controls'));
  };
}
function toggleAccess() {
  return run($('#access'), async () => {
    const owner = scope, cid = scope.conversationId, armed = $('#access').getAttribute('aria-checked') === 'true';
    const body = cid ? { ...scope, enabled: !armed } : armed ?
      { windowId: scope.windowId, draftId: scope.draftId, pendingToken: state.pendingToken || undefined, cancelPending: true } :
      { windowId: scope.windowId, draftId: scope.draftId, pendingNewConversation: true, enabled: true };
    const pending = post('/api/access', body);
    accessRequest = pending; header();
    try {
      const result = await pending;
      if (owner !== scope) return;
      state = { ...state, ...result };
      header();
      await sync.refresh();
    } finally { if (accessRequest === pending) { accessRequest = null; header(); } }
  });
}
$('#access').onclick = $('#cancel-arm').onclick = toggleAccess;
function menuAction(id, action) {
  const control = $(id);
  control.onclick = () => { $('#more-actions')?.hidePopover?.(); void action(control); };
}
menuAction('#toggle-capsule', control => capsule(control, localCapsuleHidden(state, scope)));
menuAction('#test-connection', control => run(control, async () => {
  const owner = scope, result = await post('/api/test-connection', scope);
  if (owner === scope) toast(result.message || '连接正常');
}));
menuAction('#quick-diagnostics', async () => {
  await selectTab('settings');
  if (view === 'settings') views.settings.diagnostics();
});

function showBootError(error) {
  const banner = $('#offline');
  if (!banner) return;
  setText(banner, '面板初始化失败：' + (error?.message || String(error || '未知错误')));
  banner.hidden = false;
}
window.addEventListener('error', event => { if (!views) showBootError(event.error || event.message); });

try {
  scope = readScope();
  mountViews(); header();
  sync = createStateSync({ scope: () => scope, view: () => view,
    query: tab => tab === 'history' ? views.history.query() : tab === 'workbench' ? { historyLimit: 12 } : {},
    onState: receive, onClock: checkScope, onOffline(message) { setText($('#offline'), message); $('#offline').hidden = !message; } });
  for (const event of ['popstate', 'hashchange', 'focus']) window.addEventListener(event, checkScope);
  window.sidecar?.onConversationChange?.(event => {
    const data = typeof event === 'string' || event === null ? { conversationId: event } : event ?? window.sidecar;
    if (data && typeof data === 'object' && 'conversationId' in data) {
      hostNotice = { conversationId: data.conversationId, windowId: data.windowId, draftId: data.draftId, search: readSearch() };
    }
    checkScope();
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) checkScope(); });
  window.addEventListener('message', event => { if (event.data?.type === 'theme-change') applyTheme(); });
  sync.start();
} catch (error) {
  showBootError(error);
}
})();
