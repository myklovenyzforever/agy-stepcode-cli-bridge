(() => {
const NS = (window.__StepCodePanel ||= {});

/** Transport, scoped snapshots and small DOM updates shared by the three views. */
async function request(path, options) {
  const host = window.sidecar;
  const response = await (host?.fetch ? host.fetch(path, options) : window.fetch(path, options));
  const raw = await response.text();
  let data = null;
  if (raw) {
    try { data = JSON.parse(raw); } catch { /* plain text error response */ }
  }
  if (!response.ok || data?.ok === false || (raw && data === null)) {
    const fallback = raw && !raw.trim().startsWith('<') ? raw.trim().slice(0, 180) : '';
    const error = new Error(data?.error || fallback || 'HTTP ' + response.status);
    error.status = response.status;
    error.code = data?.errorCode;
    throw error;
  }
  return data ?? {};
}

function get(path, query = {}, signal) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value != null && value !== '') params.set(key, value);
    else if (key === 'conversationId') params.set(key, '');
  }
  return request(path + (params.size ? '?' + params : ''), { method: 'GET', cache: 'no-store', signal });
}

function post(path, body, signal) {
  return request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal });
}

function scopeKey({ conversationId, windowId, draftId }) {
  return JSON.stringify([windowId, conversationId, draftId]);
}

function uniqueId() {
  return crypto.randomUUID?.() || Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
}

async function getJob(scope, id, sinceRevision, signal) {
  const result = await get('/api/job', { ...scope, id, sinceRevision, includeSteps: 'summary', includeFullOutput: 1, includeDiff: 1 }, signal);
  if (result.unchanged) return null;
  if (!result.job) throw new Error('任务详情为空。');
  return { ...result.job, revision: result.revision ?? result.job.revision };
}

function ownActive(state, cid) {
  if (!cid) return [];
  // conversationActiveJobs is already scoped. Older activeJobs arrays can contain other windows.
  return (state.conversationActiveJobs ?? state.activeJobs ?? []).filter(job =>
    (job.conversationId ?? (state.conversationActiveJobs ? cid : null)) === cid);
}

const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = String(text);
  return node;
};

function button(label, onClick, className) {
  const node = el('button', className, label);
  node.type = 'button';
  node.addEventListener('click', onClick);
  return node;
}

function setText(node, value) {
  const text = String(value ?? '');
  if (node.textContent !== text) node.textContent = text;
}

const composing = new WeakSet();
document.addEventListener('compositionstart', event => composing.add(event.target), true);
document.addEventListener('compositionend', event => composing.delete(event.target), true);
function isComposing(event) {
  return event.isComposing || event.keyCode === 229 || composing.has(event.target);
}

function protectedContent(node) {
  const focused = document.activeElement;
  if (focused && (node.contains(focused) || composing.has(node))) return true;
  const selection = document.getSelection();
  return Boolean(selection?.rangeCount && !selection.isCollapsed && selection.getRangeAt(0).intersectsNode(node));
}

const signatures = new WeakMap();
const deferred = new Map();
function flushPatches() {
  for (const [node, [signature, build]] of deferred) {
    if (!node.isConnected) deferred.delete(node);
    else patchContent(node, signature, build);
  }
}
for (const event of ['focusout', 'selectionchange', 'compositionend']) {
  document.addEventListener(event, () => { if (deferred.size) queueMicrotask(flushPatches); }, true);
}
function patchContent(node, signature, build) {
  deferred.delete(node);
  if (signatures.get(node) === signature) return false;
  if (protectedContent(node)) { deferred.set(node, [signature, build]); return false; }
  node.replaceChildren(build());
  signatures.set(node, signature);
  return true;
}

function clearContent(node) {
  signatures.delete(node);
  deferred.delete(node);
  node.replaceChildren();
}

function setField(field, value) {
  if (field === document.activeElement || composing.has(field)) return;
  if (field.type === 'checkbox') field.checked = Boolean(value);
  else if (field.value !== String(value ?? '')) field.value = value ?? '';
}

// Keep rows, details disclosure state and focused controls when a snapshot only changes their data.
function syncRows(parent, rows, keyOf, create, update) {
  const old = new Map(Array.from(parent.children, node => [node.dataset.key, node]));
  let at = parent.firstElementChild;
  for (const row of rows) {
    const key = String(keyOf(row));
    const node = old.get(key) || create(row);
    node.dataset.key = key;
    old.delete(key);
    if (node !== at) parent.insertBefore(node, at);
    update(node, row);
    at = node.nextElementSibling;
  }
  for (const node of old.values()) node.remove();
}

function setOptions(select, choices, value) {
  const signature = JSON.stringify(choices);
  patchContent(select, signature, () => {
    const options = document.createDocumentFragment();
    for (const [key, label] of choices) options.append(new Option(label, key, false, String(key) === String(value ?? '')));
    return options;
  });
  setField(select, value);
}

function formatTime(value) {
  if (value == null || value === '') return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('zh-CN', { hour12: false });
}

function elapsed(ms) {
  const seconds = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  return seconds >= 3600 ? Math.floor(seconds / 3600) + '时 ' + Math.floor(seconds % 3600 / 60) + '分'
    : seconds >= 60 ? Math.floor(seconds / 60) + '分 ' + seconds % 60 + '秒' : seconds + '秒';
}

function dateElapsed(node, job) {
  const start = new Date(job.startedAt || job.createdAt).getTime();
  if (job.status === 'running') {
    node.dataset.elapsedStart = String(Number.isFinite(start) ? start : Date.now() - (Number(job.durationMs) || 0));
  } else delete node.dataset.elapsedStart;
  setText(node, elapsed(node.dataset.elapsedStart ? Date.now() - Number(node.dataset.elapsedStart) : job.durationMs));
}

function createStateSync({ scope, view, query, onState, onOffline, onClock }) {
  let timer, clock, current, failures = 0;
  function pause() {
    clearTimeout(timer);
    clearInterval(clock);
    current?.abort();
    current = null;
  }
  async function refresh() {
    clearTimeout(timer);
    current?.abort();
    if (document.hidden) return;
    const controller = new AbortController();
    current = controller;
    const target = scope(), tab = view();
    const matches = () => current === controller && scopeKey(scope()) === scopeKey(target) && view() === tab && !document.hidden;
    let delay = 6000;
    try {
      const state = await get('/api/state', { view: tab, ...target, ...query(tab) }, controller.signal);
      if (!matches()) return;
      if ((state.conversationId || '') !== (target.conversationId || '')) throw new Error('对话已切换，正在重新连接。');
      failures = 0;
      onOffline('');
      onState(state);
      if (ownActive(state, target.conversationId).length) delay = 1500;
      else if (tab === 'settings') delay = 12000;
    } catch (error) {
      if (!matches()) return;
      failures++;
      delay = Math.min(30000, 2000 * 2 ** Math.min(failures - 1, 4));
      onOffline('与 Bridge 的连接中断，正在重连。' + (error.message || ''));
    } finally {
      if (current === controller) {
        current = null;
        if (!document.hidden) timer = setTimeout(refresh, delay);
      }
    }
  }
  function wake() {
    pause();
    if (document.hidden) return;
    clock = setInterval(() => {
      onClock();
      for (const node of document.querySelectorAll('[data-elapsed-start]')) {
        if (!node.closest('[hidden]')) setText(node, elapsed(Date.now() - Number(node.dataset.elapsedStart)));
      }
    }, 1000);
    void refresh();
  }
  document.addEventListener('visibilitychange', wake);
  return { start: wake, refresh, stop() { pause(); document.removeEventListener('visibilitychange', wake); } };
}

Object.assign(NS, {
  get, post, scopeKey, uniqueId, getJob, ownActive, el, button, setText, isComposing,
  patchContent, clearContent, setField, syncRows, setOptions, formatTime, elapsed, dateElapsed, createStateSync
});
})();
