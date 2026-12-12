/** CDP transport and page-scoped floating capsules for one Antigravity debugger. */
import { randomUUID, createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { get as httpGet } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CdpWebSocket } from './cdp-socket.mjs';
import { PLUGIN_ROOT } from './paths.mjs';

const OVERLAY = 'window.__AGYStepCodeBridgeOverlay';
const SCRIPT = join(PLUGIN_ROOT, 'sidecars', 'panel', 'overlay-client.js');
const LOGO = join(PLUGIN_ROOT, 'assets', 'logo.svg');
const LOOPBACK = ['127.0.0.1', 'localhost', '[::1]'];
const RECONCILE_MS = 15_000;

function portFiles(env) {
  if (env.ANTIGRAVITY_DEVTOOLS_ACTIVE_PORT_FILE) return [env.ANTIGRAVITY_DEVTOOLS_ACTIVE_PORT_FILE];
  if (env.ANTIGRAVITY_USER_DATA_DIR) return [join(env.ANTIGRAVITY_USER_DATA_DIR, 'DevToolsActivePort')];
  const home = homedir();
  const directories = [
    ...(env.APPDATA ? [join(env.APPDATA, 'Antigravity'), join(env.APPDATA, 'Antigravity IDE')] : []),
    ...(env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, 'Antigravity')] : []),
    ...(process.platform === 'darwin' ? ['Antigravity', 'Antigravity IDE'].map(name => join(home, 'Library', 'Application Support', name)) : []),
    join(home, '.antigravity-ide'), join(home, '.config', 'Antigravity'), join(home, '.config', 'Antigravity IDE'),
  ];
  return [...new Set(directories.map(dir => join(dir, 'DevToolsActivePort')))];
}

function fetchLocalJson(host, port, path) {
  return new Promise((resolve, reject) => {
    const req = httpGet({ hostname: host, port, path }, res => {
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('CDP discovery HTTP error')); }
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > 512 * 1024) req.destroy(new Error('CDP discovery response too large'));
        else chunks.push(chunk);
      });
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks, size).toString('utf8'))); }
        catch { reject(new Error('Invalid CDP discovery response')); }
      });
      res.on('error', reject);
    });
    const timer = setTimeout(() => req.destroy(new Error('CDP discovery timeout')), 1000);
    req.on('close', () => clearTimeout(timer));
    req.on('error', reject);
  });
}

function matchesSocket(address, port, path) {
  try {
    const url = new URL(address);
    return url.protocol === 'ws:' && LOOPBACK.includes(url.hostname) && Number(url.port || 80) === port
      && url.pathname === path && !url.username && !url.password && !url.search && !url.hash;
  } catch { return false; }
}

function localPage(address) {
  try {
    const url = new URL(address);
    if (url.username || url.password) return false;
    if (['http:', 'https:'].includes(url.protocol)) return LOOPBACK.includes(url.hostname) && Boolean(url.port);
    return ((url.protocol === 'file:' && !url.hostname) || (url.protocol === 'vscode-file:' && url.hostname === 'vscode-app'))
      && /\/workbench(?:-dev)?\.html$/i.test(url.pathname);
  } catch { return false; }
}

// This function also runs atomically with every page write in the verified main world.
function inspectHostPage() {
  if (window.top !== window || !document.body) return null;
  const web = ['http:', 'https:'].includes(location.protocol);
  const shell = document.querySelector('[data-testid="title-menu-bar"], [data-testid="overview-panel-host"], [class*="@container/titlebar"]');
  const sidebar = document.querySelector('[data-testid="toggle-aux-sidebar"], [data-testid="side-panel-sash"]');
  const branded = /\bAntigravity(?: IDE)?\s*$/i.test(document.title);
  if (web) {
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname) || !location.port
      || !((shell || sidebar) && branded || (shell && sidebar))) return null;
  } else {
    const local = (location.protocol === 'file:' && !location.hostname)
      || (location.protocol === 'vscode-file:' && location.hostname === 'vscode-app');
    if (!local || !/\/workbench(?:-dev)?\.html$/i.test(location.pathname) || !document.querySelector('.monaco-workbench')) return null;
  }
  const route = location.hash.startsWith('#/') ? location.hash.slice(1).split(/[?#]/)[0] : location.pathname;
  const match = route.match(/^\/c\/([^/]+)\/?$/i);
  if (!match && (web || route !== location.pathname) && !/^\/(?:c|new|new-chat|chat)?\/?$/i.test(route)) return null;
  try {
    const conversationId = match ? decodeURIComponent(match[1]) : null;
    const label = document.title.replace(/\s+-\s+Antigravity(?: IDE)?\s*$/i, '').trim();
    const separator = label.lastIndexOf(' - ');
    const title = separator < 0 ? label : label.slice(0, separator);
    const origin = web ? location.origin : location.protocol + '//' + location.host;
    const hasSidecar = Boolean(document.querySelector('[data-testid="side-panel-sash"]')
      || document.querySelector('[data-testid="toggle-aux-sidebar"][aria-expanded="true"]'));
    const focused = typeof document.hasFocus === 'function' ? Boolean(document.hasFocus()) : false;
    return { conversationId, origin, hasSidecar, focused,
      conversationTitle: conversationId && !/^Antigravity(?: IDE)?$/i.test(title) ? title : null };
  } catch { return null; }
}

const PROBE = '(' + inspectHostPage.toString() + ')()';

async function verifyBrowser(binding) {
  const version = await fetchLocalJson(binding.host, binding.port, '/json/version');
  if (!matchesSocket(version?.webSocketDebuggerUrl, binding.port, binding.browserPath)) throw new Error('CDP debugger identity changed');
}

function stillBound(binding) {
  try {
    const [port, path] = readFileSync(binding.file, 'utf8').trim().split(/\r?\n/);
    return Number(port) === binding.port && path === binding.browserPath;
  } catch { return false; }
}

async function findBrowser(file) {
  let lines;
  try { lines = readFileSync(file, 'utf8').trim().split(/\r?\n/); }
  catch { return null; }
  const port = Number(lines[0]), browserPath = lines[1]?.trim();
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^\/devtools\/browser\/[\w-]+$/.test(browserPath)) return null;
  for (const host of ['127.0.0.1', '::1']) {
    const binding = { file, host, port, browserPath };
    try { await verifyBrowser(binding); return binding; } catch {}
  }
  return null;
}

class ConnectionError extends Error {}

class CdpSession {
  constructor(address, onEvent, onClose) {
    this.address = address;
    this.onEvent = onEvent;
    this.onClose = onClose;
    this.pending = new Map();
    this.nextId = 0;
  }

  open() {
    return new Promise((resolve, reject) => {
      const ws = this.ws = new CdpWebSocket(this.address);
      const timer = setTimeout(() => { fail(); this.close(); }, 2500);
      let ended = false;
      const fail = () => {
        if (ended) return;
        ended = true;
        clearTimeout(timer);
        this.connected = false;
        const error = new ConnectionError('CDP WebSocket disconnected');
        reject(error);
        for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(error); }
        this.pending.clear();
        this.onClose();
      };
      ws.addEventListener('open', () => {
        if (ended) return this.close();
        clearTimeout(timer);
        this.connected = true;
        resolve();
      });
      ws.addEventListener('close', fail);
      ws.addEventListener('error', fail);
      ws.addEventListener('message', e => {
        if (ended) return;
        let msg;
        try { msg = JSON.parse(e.data); } catch { return; }
        if (!msg.id) { this.onEvent(msg.method, msg.params || {}); return; }
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error('CDP command failed: ' + p.method));
        else p.resolve(msg.result);
      });
    });
  }

  request(method, params = {}, timeout = 2500) {
    if (!this.connected) return Promise.reject(new ConnectionError('CDP WebSocket disconnected'));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('CDP command timed out: ' + method)); }, timeout);
      this.pending.set(id, { method, resolve, reject, timer });
      try { this.ws.send(JSON.stringify({ id, method, params })); }
      catch { clearTimeout(timer); this.pending.delete(id); reject(new ConnectionError('CDP WebSocket write failed')); }
    });
  }

  async evaluate(context, expression) {
    const world = context.uniqueId ? { uniqueContextId: context.uniqueId } : { contextId: context.id };
    const reply = await this.request('Runtime.evaluate', { ...world, expression, returnByValue: true });
    if (reply.exceptionDetails) throw new Error('Capsule script evaluation failed');
    return reply.result?.value;
  }

  close() { try { this.ws?.close(); } catch {} }
}

function quotaView(q) {
  if (!q) return null;
  return { quotaStatus: q.quotaStatus, available: q.available, stale: Boolean(q.error || q.stale),
    provider: q.provider, checkedAt: q.checkedAt, unlimited: q.unlimited, remaining: q.remaining ?? q.primary?.remaining,
    currency: q.currency ?? q.primary?.currency, primary: { remainingPercent: q.primary?.remainingPercent } };
}

function capsuleView(snapshot, scope) {
  const { conversationId: cid } = scope;
  const { settings = {}, effectiveDefaults: eff = {}, stepcodeAccess = {} } = snapshot;
  const job = cid && snapshot.activeJobs?.find(j => j.conversationId === cid);
  const failure = cid && snapshot.recentFailures?.find(f => f.conversationId === cid);
  const conv = cid && Object.hasOwn(snapshot.conversationStates || {}, cid) && snapshot.conversationStates[cid];
  return { ...scope, settings: { uiTheme: settings.uiTheme, capsuleDockMode: settings.capsuleDockMode, enableWindowOverlay: settings.enableWindowOverlay },
    stepcodeAccess: { enabled: stepcodeAccess.enabled, scope: stepcodeAccess.scope, conversationId: cid },
    effectiveDefaults: { model: eff.model, reasoningEffort: eff.reasoningEffort, provider: eff.provider,
      agentAutoModel: eff.agentAutoModel, agentAutoReasoningEffort: eff.agentAutoReasoningEffort, maxAutoReasoningEffort: eff.maxAutoReasoningEffort },
    conversationStates: conv ? { [cid]: { capsuleHidden: Boolean(conv.capsuleHidden) } } : {},
    draftCapsuleHidden: !cid && Boolean(snapshot.draftCapsuleHidden),
    pendingToken: cid ? null : snapshot.pendingToken ?? snapshot.pendingRecord?.token ?? null,
    activeJobs: job ? [{ conversationId: cid, model: job.model, reasoningEffort: job.reasoningEffort, phase: job.phase,
      startedAt: job.startedAt ?? job.createdAt, durationMs: job.startedAt || job.createdAt ? undefined : job.durationMs }] : [],
    recentFailures: failure ? [{ status: failure.status, finishedAt: failure.finishedAt, conversationId: cid }] : [],
    otherWindowActiveCount: snapshot.otherWindowActiveCount || 0, quota: quotaView(snapshot.quota) };
}

function scopeOf(t) { return { conversationId: t.cid, windowId: t.windowId, draftId: t.draftId }; }

// Navigation events can arrive back-to-back before a main-world probe finishes.
// Use their routes only to invalidate a draft. Registration always uses the live probe.
function noteNavigation(t, address) {
  t.frameUrl = address;
  if (t.cid !== null || !t.draftId) return;
  try {
    const url = new URL(address);
    const route = url.hash.startsWith('#/') ? url.hash.slice(1).split(/[?#]/)[0] : url.pathname;
    const match = route.match(/^\/c\/([^/]+)\/?$/i);
    if (match && !t.draftDestination) t.draftDestination = decodeURIComponent(match[1]);
    else if (!match && t.draftDestination) t.leftDraft = true;
    const origin = ['http:', 'https:'].includes(url.protocol) ? url.origin : url.protocol + '//' + url.host;
    if (t.origin !== origin) t.leftDraft = true;
  } catch { t.leftDraft = true; }
}

function guarded(cid, code) {
  return '(() => { const page = ' + PROBE + '; if (!page || page.conversationId !== ' + JSON.stringify(cid)
    + ') return false; ' + code + ' })()';
}
export class CdpCapsuleInjector {
  constructor({ hub, httpBridge, devToolsPortFiles }) {
    this.hub = hub;
    this.httpBridge = httpBridge;
    this.portFiles = devToolsPortFiles;
    this.generation = 1;
    this.disposed = false;
    this.targets = new Map();
    this.warmed = new Map();
    this.discoveryError = null;
  }

  getStatus() {
    const pages = [...this.targets.values()];
    return { connectedTargets: pages.filter(t => t.session?.connected).length, mountedTargets: pages.filter(t => t.instanceId).length,
      connectionError: this.discoveryError || this.browserWatch?.error || pages.find(t => t.connectionError)?.connectionError || null,
      injectionError: pages.find(t => t.injectionError)?.injectionError || null };
  }

  start() {
    if (this.timer || this.disposed) return;
    this.timer = setInterval(() => void this.syncNow(), RECONCILE_MS);
    this.timer.unref?.();
    void this.syncNow();
    // Jobs change the Hub's local version without an HTTP settings event. This
    // reads one number in-process; idle renderers receive no CDP commands.
    let version = this.hub.store.stateVersion;
    this.versionTimer = setInterval(() => {
      if (version !== this.hub.store.stateVersion) {
        version = this.hub.store.stateVersion;
        this.settingsChanged();
      }
    }, 750);
    this.versionTimer.unref?.();
  }

  settingsChanged() {
    for (const t of this.targets.values()) if (t.ready && t.eligible) this._schedule(t);
  }

  _current(generation, t) {
    return !this.disposed && generation === this.generation && (!t || this.targets.get(t.key) === t);
  }

  _loadOverlay() {
    const signature = [SCRIPT, LOGO].map(file => { const s = statSync(file); return [s.size, s.mtimeMs].join('-'); }).join('/');
    if (this.overlay?.signature !== signature) {
      this.overlay = { signature, version: '2.2.2/' + signature, code: readFileSync(SCRIPT, 'utf8'), brandSvg: readFileSync(LOGO, 'utf8') };
    }
    return this.overlay;
  }

  async _watchBrowser(binding, g) {
    const host = binding.host === '::1' ? '[::1]' : binding.host;
    const address = 'ws://' + host + ':' + binding.port + binding.browserPath;
    const prev = this.browserWatch;
    if (prev?.address === address && prev.ready) return;
    const watch = this.browserWatch = { address, ready: false };
    prev?.session.close();
    const current = () => this._current(g) && this.browserWatch === watch;
    const session = watch.session = new CdpSession(address, (method, params) => {
      if (!current() || !watch.ready) return;
      const info = params.targetInfo, id = info?.targetId ?? params.targetId;
      const tracked = [...this.targets.values()].some(t => t.id === id);
      if ((method === 'Target.targetDestroyed' && tracked) ||
        (info?.type === 'page' && ['Target.targetCreated', 'Target.targetInfoChanged'].includes(method) && tracked !== localPage(info.url))) {
        void this.syncNow();
      }
    }, () => {
      if (current()) { watch.ready = false; watch.error = 'CDP 调试实例通知已断开'; }
    });
    try {
      await session.open();
      if (!current()) return;
      await session.request('Target.setDiscoverTargets', { discover: true });
      if (current()) watch.ready = true;
    } catch {
      if (current()) watch.error = 'CDP 调试实例通知连接失败';
      session.close();
    }
  }

  async _discoverTargets(generation) {
    const candidates = this.portFiles || portFiles(this.hub.env || process.env);
    let files = this.boundFile ? [this.boundFile] : candidates;
    let found = (await Promise.all(files.map(findBrowser))).filter(Boolean);
    if (!this._current(generation)) return [];
    if (!found.length && this.boundFile) {
      this.boundFile = null;
      files = candidates;
      found = (await Promise.all(files.map(findBrowser))).filter(Boolean);
      if (!this._current(generation)) return [];
    }
    if (!found.length) throw new ConnectionError('未发现可验证的 Antigravity 调试实例');
    const binding = found[0];
    if (found.some(b => b.port !== binding.port || b.host !== binding.host || b.browserPath !== binding.browserPath)) {
      throw new ConnectionError('存在多个调试实例，需要当前宿主的 DevToolsActivePort');
    }
    this.boundFile = binding.file;
    if (this.timer) await this._watchBrowser(binding, generation);
    if (!this._current(generation)) return [];
    const list = await fetchLocalJson(binding.host, binding.port, '/json/list');
    if (!Array.isArray(list)) throw new ConnectionError('无法读取 CDP 目标列表');
    const out = [];
    for (const page of list) {
      if (page?.type !== 'page' || typeof page.id !== 'string' || !/^[\w-]+$/.test(page.id) || !localPage(page.url)) continue;
      const path = '/devtools/page/' + page.id;
      if (!matchesSocket(page.webSocketDebuggerUrl, binding.port, path)) continue;
      const host = binding.host === '::1' ? '[::1]' : binding.host;
      const wsUrl = 'ws://' + host + ':' + binding.port + path;
      out.push({ id: page.id, key: binding.browserPath + '@' + wsUrl, wsUrl, binding, metadata: JSON.stringify([page.url, page.title]) });
    }
    return out;
  }

  syncNow() {
    if (this.disposed) return Promise.resolve();
    if (this.discovery) { this.discoverAgain = true; return this.discovery; }
    const g = this.generation;
    this.discovery = (async () => {
      do {
        this.discoverAgain = false;
        let list = [];
        try { list = await this._discoverTargets(g); if (this._current(g)) this.discoveryError = null; }
        catch (err) {
          if (this._current(g)) {
            this.discoveryError = err instanceof ConnectionError ? err.message : 'CDP 目标发现失败';
            const watch = this.browserWatch;
            this.browserWatch = null;
            watch?.session.close();
          }
        }
        if (!this._current(g)) return;
        const keys = new Set(list.map(page => page.key));
        const removed = [...this.targets.values()].filter(t => !keys.has(t.key));
        for (const t of removed) this.targets.delete(t.key);
        await Promise.all(removed.map(t => this._retire(t)));
        if (!this._current(g)) return;
        await Promise.all(list.map(page => {
          let t = this.targets.get(page.key);
          if (!t) {
            t = { ...page, windowId: createHash('sha256').update(page.key).digest('hex'), draftId: null,
              bindingName: '__agyStepCode_' + randomUUID().replaceAll('-', ''), contexts: new Map(),
              revision: 0, work: Promise.resolve(), actions: Promise.resolve(), refreshes: new Set() };
            this.targets.set(t.key, t);
          }
          if (t.metadata !== page.metadata) { t.metadata = page.metadata; this._invalidate(t); }
          return this._schedule(t);
        }));
      } while (this.discoverAgain && this._current(g));
    })().finally(() => { this.discovery = null; });
    return this.discovery;
  }

  _schedule(t) {
    const g = this.generation;
    if (!this._current(g, t) || t.queued) return t.work;
    t.queued = true;
    t.work = t.work.then(async () => {
      t.queued = false;
      if (this._current(g, t)) await this._syncPage(t, g);
    }).catch(err => {
      if (!this._current(g, t)) return;
      if (err instanceof ConnectionError || !t.session?.connected) t.connectionError = 'CDP 调试连接失败';
      else t.injectionError = '胶囊上下文验证、脚本执行或挂载失败';
    });
    return t.work;
  }

  _invalidate(t) {
    t.revision++;
    t.probeRequired = true;
    t.eligible = false;
  }

  _event(t, g, method, params) {
    if (!this._current(g, t)) return;
    if (method === 'Runtime.bindingCalled') {
      if (!t.eligible || params.name !== t.bindingName || params.executionContextId !== t.context?.id) return;
      let msg;
      try { msg = JSON.parse(params.payload); } catch { return; }
      if (!msg || msg.instanceId !== t.instanceId) return;
      if (msg.type === 'rpc') return this._acceptRpc(t, g, msg.request);
      if (msg.type !== 'route') return;
    } else if (method === 'Runtime.executionContextCreated') {
      const ctx = params.context;
      if (!ctx?.auxData?.isDefault) return;
      t.contexts.set(ctx.id, ctx);
      if (ctx.auxData.frameId !== t.frameId) return;
      t.context = ctx;
    } else if (method === 'Runtime.executionContextDestroyed') {
      t.contexts.delete(params.executionContextId);
      if (!t.context || t.context.id !== params.executionContextId) return;
      t.context = null;
    } else if (method === 'Runtime.executionContextsCleared') {
      t.contexts.clear();
      t.context = null;
    } else if (method === 'Page.frameNavigated') {
      if (params.frame.parentId) return;
      t.frameId = params.frame.id;
      noteNavigation(t, params.frame.url);
      t.context = [...t.contexts.values()].reverse().find(ctx => ctx.auxData.frameId === t.frameId);
    } else if (method === 'Page.navigatedWithinDocument') {
      if (params.frameId !== t.frameId) return;
      noteNavigation(t, params.url);
    } else if (method === 'Page.domContentEventFired' || method === 'Page.loadEventFired') {
      if (t.eligible) return;
    } else return;
    this._invalidate(t);
    if (t.ready) this._schedule(t);
  }

  async _connect(t, g) {
    const session = new CdpSession(t.wsUrl,
      (method, params) => { if (t.session === session) this._event(t, g, method, params); },
      () => {
        if (t.session !== session || !this._current(g, t)) return;
        t.ready = false;
        t.contexts.clear();
        t.context = null;
        t.instanceId = null;
        t.connectionError = 'CDP WebSocket 已断开';
        this._invalidate(t);
      });
    t.session = session;
    const live = () => this._current(g, t) && t.session === session;
    try {
      await session.open();
      if (!live()) return;
      // Bind the opened socket to the same browser that advertised the page,
      // including across a host restart that reuses the debug port.
      await verifyBrowser(t.binding);
    } catch {
      session.close();
      throw new ConnectionError('CDP debugger connection failed');
    }
    if (!live()) return;
    t.connectionError = null;
    try {
      await session.request('Page.enable');
      if (!live()) return;
      const { frameTree } = await session.request('Page.getFrameTree');
      if (!live()) return;
      t.frameId = frameTree.frame.id;
      t.frameUrl = frameTree.frame.url;
      await session.request('Runtime.enable');
      if (!live()) return;
      t.ready = true;
      this._invalidate(t);
    } catch (err) {
      // Retry domain setup on the next reconciliation without classifying a
      // protocol/evaluation exception as a discovery failure.
      if (session.connected && live()) t.injectionError = 'CDP 页面上下文初始化失败';
      throw err;
    }
  }

  async _register(t, page, valid) {
    const cid = page.conversationId;
    const hasSidecar = Boolean(page.hasSidecar), focused = Boolean(page.focused);
    if (cid === t.cid && page.conversationTitle === t.title && (cid !== null || (hasSidecar === t.hasSidecar && focused === t.focused)) && !t.leftDraft) return;
    // A click emitted just before pushState belongs to the old draft. Finish
    // it before the very first metadata registration can create the new CID.
    await t.actions;
    if (!valid()) return;
    const freshDraft = cid === null ? (t.cid === null && !t.leftDraft && t.draftId || randomUUID()) : null;
    const claiming = t.cid === null && cid !== null && t.draftId && !t.leftDraft && (!t.draftDestination || t.draftDestination === cid);
    const params = { windowId: t.windowId, conversationId: cid, draftId: claiming ? t.draftId : freshDraft,
      conversationTitle: page.conversationTitle || undefined, hasSidecar, focused };
    let result;
    try {
      const token = claiming && (this.hub.pendingRecord ? this.hub.pendingRecord(params)?.token : t.pendingToken);
      result = await this.hub.registerWindow(claiming ? { ...params, claimPending: true, pendingToken: token || undefined } : params);
    } catch (err) {
      if (!claiming || !['CONVERSATION_ALREADY_EXISTS', 'PENDING_SCOPE_MISMATCH'].includes(err.errorCode)) throw err;
      if (!valid()) return;
      result = await this.hub.registerWindow({ ...params, draftId: null });
    }
    if (!valid()) return;
    if (t.cid !== cid || t.draftId !== freshDraft) t.undoPayload = null;
    t.cid = cid;
    t.title = page.conversationTitle;
    t.hasSidecar = hasSidecar;
    t.focused = focused;
    t.draftId = freshDraft;
    t.draftDestination = null;
    t.leftDraft = false;
    t.pendingToken = freshDraft ? result?.pendingToken ?? null : null;
    t.signature = null;
  }

  async _syncPage(t, g) {
    if (!t.ready) {
      if (t.session?.connected) t.session.close();
      await this._connect(t, g);
    }
    if (!this._current(g, t) || !t.ready) return;
    const { context, revision, session } = t;
    const valid = () => this._current(g, t) && t.revision === revision && session.connected;
    if (!context) return;
    if (t.probeRequired || !t.eligible) {
      if (!stillBound(t.binding)) {
        await this._unmount(t);
        session.close();
        throw new ConnectionError('CDP debugger identity changed');
      }
      const page = localPage(t.frameUrl) && await session.evaluate(context, PROBE);
      if (!valid()) return;
      if (!page || (t.origin && t.origin !== page.origin)) {
        await this._unmount(t);
        if (!page && localPage(t.frameUrl) && (t.probeRetries || 0) < 4) {
          t.probeRetries = (t.probeRetries || 0) + 1;
          clearTimeout(t.probeRetryTimer);
          t.probeRetryTimer = setTimeout(() => {
            t.probeRetryTimer = null;
            if (this._current(g, t) && t.ready && !t.eligible) { this._invalidate(t); void this._schedule(t); }
          }, 600);
          t.probeRetryTimer.unref?.();
        }
        return;
      }
      t.probeRetries = 0;
      clearTimeout(t.probeRetryTimer);
      t.probeRetryTimer = null;
      await this._register(t, page, valid);
      if (!valid()) return;
      t.origin = page.origin;
      t.eligible = true;
      t.probeRequired = false;
    }

    const settings = this.hub.store.getSettings();
    if (settings.enableWindowOverlay === false || settings.capsuleDockMode === 'sidebar') {
      await this._unmount(t);
      return;
    }
    const overlay = this._loadOverlay();
    const mount = !t.instanceId || t.mountContext !== context || t.overlayVersion !== overlay.version;
    if (!mount && t.signature && t.lastVersion != null && t.lastVersion === this.hub.store.stateVersion) {
      this._warm(t, g);
      return;
    }
    const scope = scopeOf(t);
    const query = { view: 'capsule', ...scope };
    const snapshot = await (this.hub.getCapsuleSnapshot?.(query) ?? this.hub.getState(query));
    if (!valid()) return;
    const view = capsuleView(snapshot, scope);
    t.pendingToken = view.pendingToken;
    t.provider = view.effectiveDefaults.provider;
    const signature = JSON.stringify(view);
    if (mount || signature !== t.signature) {
      const state = JSON.stringify({ ...view, stateVersion: snapshot.stateVersion });
      let expression;
      if (mount) {
        if (t.bindingContext !== context) {
          await session.request('Runtime.addBinding', { name: t.bindingName, executionContextId: context.id });
          if (!valid()) return;
          t.bindingContext = context;
        }
        t.instanceId = null;
        t.mountToken = randomUUID();
        t.mountContext = context;
        const config = { transport: 'cdp', version: overlay.version, ownerId: t.mountToken,
          bindingName: t.bindingName, windowId: t.windowId, brandSvg: overlay.brandSvg };
        const visible = !view.draftCapsuleHidden && !view.conversationStates[t.cid]?.capsuleHidden;
        expression = 'window.__AGYStepCodeBridgeConfig = ' + JSON.stringify(config) + ';\n' + overlay.code
          + '\nconst ov = ' + OVERLAY + '; if (!ov || ov.ownerId !== ' + JSON.stringify(t.mountToken)
          + ') throw Error("Capsule mount failed"); ov.updateState(' + state + ');'
          + (visible ? 'if (document.getElementById("agy-stepcode-bridge-capsule")?.dataset.instanceId !== ov.instanceId) throw Error("Capsule host missing");' : '')
          + 'return ov.instanceId;';
      } else {
        expression = 'const ov = ' + OVERLAY + '; if (!ov || ov.instanceId !== ' + JSON.stringify(t.instanceId)
          + ') return false; ov.updateState(' + state + '); return ov.instanceId;';
      }
      const instance = await session.evaluate(context, guarded(t.cid, expression));
      if (!valid()) return;
      if (typeof instance !== 'string' || !instance) {
        t.instanceId = null;
        this._invalidate(t);
        throw new Error('Capsule mount missing');
      }
      t.instanceId = instance;
      t.overlayVersion = overlay.version;
      t.signature = signature;
    }
    t.lastVersion = snapshot.stateVersion;
    t.injectionError = null;
    this._warm(t, g);
  }

  _warm(t, g) {
    if (!this.hub.warmMetadata) return;
    const key = t.provider || '';
    const last = this.warmed.get(key) || 0;
    if (Date.now() - last < 30_000) return;
    this.warmed.set(key, Date.now());
    void Promise.resolve(this.hub.warmMetadata({ conversationId: t.cid })).then(() => {
      if (this._current(g, t)) this.settingsChanged();
    }).catch(() => {});
  }

  _acceptRpc(t, g, req) {
    if (!req || typeof req.id !== 'string' || req.method !== 'POST') return;
    if (!stillBound(t.binding)) { this._invalidate(t); void this.syncNow(); return; }
    const scope = scopeOf(t), context = t.context, instance = t.instanceId;
    const run = async () => {
      if (!this._current(g, t) || t.context !== context || t.instanceId !== instance) return;
      let response;
      try {
        if (!Number.isFinite(req.expiresAt) || Date.now() > req.expiresAt) throw new Error('expired');
        const data = await this._dispatch(t, req, scope);
        response = { id: req.id, ok: true, data };
      } catch (err) {
        response = { id: req.id, ok: false, error: err.message === 'expired' ? '请求已超时，请重试。'
          : err.message === 'scope' ? '当前页面已改变，请重试。' : '操作失败，请重试。' };
      }
      if (!this._current(g, t) || t.context !== context || t.instanceId !== instance || !t.session.connected) return;
      const code = 'const ov = ' + OVERLAY + '; if (ov?.instanceId !== ' + JSON.stringify(instance)
        + ') return false; ov.deliverRpcResponses(' + JSON.stringify([response]) + '); return true;';
      try { await t.session.evaluate(context, guarded(scope.conversationId, code)); }
      catch { if (this._current(g, t) && t.session.connected && t.context === context) t.injectionError = '胶囊操作回执投递失败'; }
      if (this._current(g, t)) this._schedule(t);
    };
    if (req.path === '/api/refresh') {
      const reply = run().finally(() => t.refreshes.delete(reply));
      t.refreshes.add(reply);
    } else {
      t.actions = t.actions.then(run);
    }
  }

  async _dispatch(t, req, scope) {
    const { conversationId: cid, windowId, draftId } = scope;
    const b = req.body || {};
    if ((b.windowId != null && b.windowId !== windowId) || (b.draftId != null && b.draftId !== draftId)
      || (b.conversationId ?? null) !== cid) throw new Error('scope');
    const post = (path, body) => this.httpBridge.dispatchApi('POST', path, {}, body);
    if (req.path === '/api/access') {
      let body;
      if (cid && typeof b.enabled === 'boolean') body = { conversationId: cid, windowId, enabled: b.enabled };
      else if (!cid && b.windowId === windowId && b.draftId === draftId && draftId) {
        if (b.cancelPending) body = { windowId, draftId, pendingToken: t.pendingToken || undefined, cancelPending: true };
        else if (b.pendingNewConversation && b.enabled === true) body = { windowId, draftId, pendingNewConversation: true, enabled: true };
      }
      if (!body) throw new Error('scope');
      const result = await post(req.path, body);
      const pendingToken = cid ? null : result.pendingToken ?? result.pendingRecord?.token ?? null;
      if (t.draftId === draftId) t.pendingToken = pendingToken;
      return { pendingToken, stateVersion: result.stateVersion,
        stepcodeAccess: { enabled: result.stepcodeAccess.enabled, scope: result.stepcodeAccess.scope, conversationId: cid } };
    }
    if (req.path === '/api/capsule-visibility') {
      const appliedScope = cid ? 'conversation' : 'draft';
      if (b.scope !== appliedScope || typeof b.visible !== 'boolean' || (!cid && (b.draftId !== draftId || b.windowId !== windowId))) throw new Error('scope');
      // Replay the exact Hub receipt, even when an already-hidden scope had
      // previousVisible=false. New requests always include the full window scope.
      const undo = t.undoPayload;
      const replay = undo && Object.entries(undo).every(([key, value]) => b[key] === value);
      const body = replay ? undo : { ...scope, scope: appliedScope, visible: b.visible };
      const result = await post(req.path, body);
      t.undoPayload = replay ? null : result.undoPayload;
      return { appliedScope: result.appliedScope, visible: result.visible, effectiveVisible: result.effectiveVisible,
        previousVisible: result.previousVisible, undoPayload: result.undoPayload, stateVersion: result.stateVersion };
    }
    if (req.path === '/api/refresh') {
      const quota = this.hub.refreshQuota ? await this.hub.refreshQuota(true, cid) : (await post(req.path, scope)).quota;
      return { quota: quotaView(quota) };
    }
    throw new Error('Unsupported capsule request');
  }

  async _unmount(t) {
    if (t.mountToken && t.session?.connected && t.mountContext) {
      const instanceCheck = t.instanceId ? ' && ov.instanceId === ' + JSON.stringify(t.instanceId) : '';
      const code = '(() => { const ov = ' + OVERLAY + '; if (ov?.ownerId === ' + JSON.stringify(t.mountToken) + instanceCheck + ') ov.dispose(); })()';
      // A destroyed execution world already removed the old capsule.
      if (t.mountContext === t.context) await t.session.evaluate(t.mountContext, code);
    }
    t.instanceId = t.mountToken = t.signature = null;
  }

  async _retire(t) {
    clearTimeout(t.probeRetryTimer);
    t.probeRetryTimer = null;
    this.hub.unregisterWindow?.(t.windowId);
    await Promise.allSettled([t.work, t.actions, ...t.refreshes]);
    try { await this._unmount(t); } catch {}
    if (t.bindingContext && t.session?.connected) {
      await t.session.request('Runtime.removeBinding', { name: t.bindingName }, 800).catch(() => {});
      if (t.bindingContext === t.context) {
        const name = JSON.stringify(t.bindingName);
        await t.session.evaluate(t.context, 'if (window.__AGYStepCodeBridgeConfig?.bindingName !== ' + name + ') delete window[' + name + ']').catch(() => {});
      }
    }
    t.session?.close();
  }

  dispose() {
    if (this.teardown) return this.teardown;
    this.disposed = true;
    this.generation++;
    clearInterval(this.timer);
    clearInterval(this.versionTimer);
    this.teardown = (async () => {
      await this.discovery;
      await Promise.all([...this.targets.values()].map(t => this._retire(t)));
      this.targets.clear();
      this.browserWatch?.session.close();
      this.browserWatch = null;
    })();
    return this.teardown;
  }
}
