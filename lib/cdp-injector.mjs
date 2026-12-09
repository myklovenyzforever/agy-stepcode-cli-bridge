/**
 * @fileoverview CDP DevToolsActivePort probe and Antigravity main-window Floating Capsule injector.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { get as httpGet } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CdpWebSocket } from './cdp-socket.mjs';
import { PLUGIN_ROOT } from './paths.mjs';

const OVERLAY_JS_PATH = join(PLUGIN_ROOT, 'sidecars', 'panel', 'overlay-client.js');
const OVERLAY_GLOBAL_KEY = '__AGYStepCodeBridgeOverlay';
const BRIDGE_CONFIG_KEY = '__AGYStepCodeBridgeConfig';
const QUOTA_REFRESH_MS = 30_000;

function getDevToolsPortFiles(env = process.env, homeDir = homedir()) {
  const candidates = [];
  if (env.APPDATA) {
    candidates.push(join(env.APPDATA, 'Antigravity', 'DevToolsActivePort'));
    candidates.push(join(env.APPDATA, 'Antigravity IDE', 'DevToolsActivePort'));
  }
  if (env.LOCALAPPDATA) {
    candidates.push(join(env.LOCALAPPDATA, 'Antigravity', 'DevToolsActivePort'));
  }
  if (process.platform === 'darwin') {
    candidates.push(join(homeDir, 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort'));
    candidates.push(join(homeDir, 'Library', 'Application Support', 'Antigravity IDE', 'DevToolsActivePort'));
  }
  candidates.push(join(homeDir, '.antigravity-ide', 'DevToolsActivePort'));
  candidates.push(join(homeDir, '.config', 'Antigravity', 'DevToolsActivePort'));
  candidates.push(join(homeDir, '.config', 'Antigravity IDE', 'DevToolsActivePort'));
  return Array.from(new Set(candidates));
}

function fetchLocalJson(port, path, timeoutMs = 1000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(val);
    };
    const timer = setTimeout(() => {
      req.destroy(new Error('timeout'));
    }, timeoutMs);
    timer.unref?.();

    const req = httpGet({ hostname: '127.0.0.1', port, path }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return finish(new Error(`HTTP ${res.statusCode}`));
      }
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (c) => {
        raw += c;
        if (raw.length > 512 * 1024) req.destroy(new Error('too_large'));
      });
      res.on('end', () => {
        try {
          finish(null, JSON.parse(raw));
        } catch (err) {
          finish(err);
        }
      });
      res.on('error', finish);
    });
    req.on('error', finish);
  });
}

function isAntigravityMainTarget(t) {
  if (!t || typeof t !== 'object') return false;
  if (t.type !== 'page') return false;
  const url = String(t.url || '').trim();
  const ws = String(t.webSocketDebuggerUrl || '').trim();
  if (!/^ws:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+\//i.test(ws)) return false;
  try {
    const page = new URL(url);
    const loopback = ['localhost','127.0.0.1','[::1]'].includes(page.hostname);
    if (loopback && ['http:', 'https:'].includes(page.protocol) && page.port) {
      return /^\/c\//.test(page.pathname) || /Antigravity(?: IDE)?$/i.test(t.title || '');
    }
    return ['file:', 'vscode-file:'].includes(page.protocol) && /\/workbench(?:-dev)?\.html$/i.test(page.pathname);
  } catch { return false; }
}

function getTargetConversationId(url) {
  try {
    const match = new URL(url).pathname.match(/\/c\/([^/]+)/i);
    return match ? decodeURIComponent(match[1]) : null;
  } catch {
    return null;
  }
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function parseConversationTitle(pageTitle) {
  const name = decodeHtmlEntities(pageTitle).trim().replace(/ - Antigravity(?: IDE)?$/i, '').trim();
  if (!name || /^Antigravity(?: IDE)?$/i.test(name)) return null;
  const split = name.lastIndexOf(' - ');
  return split < 0 ? { title: name } : { title: name.slice(0, split), workspaceName: name.slice(split + 3) };
}

class CdpSession {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.connected = false;
    this.connecting = null;
  }

  async ensureConnected() {
    if (this.connected && this.ws && this.ws.readyState === CdpWebSocket.OPEN) return;
    if (this.connecting) return this.connecting;
    this.connecting = new Promise((resolve, reject) => {
      const ws = new CdpWebSocket(this.wsUrl);
      this.ws = ws;
      const timer = setTimeout(() => {
        try { ws.close(); } catch {}
        reject(new Error('CDP WS connect timeout'));
      }, 2500);
      timer.unref?.();

      ws.addEventListener('open', () => {
        clearTimeout(timer);
        this.connected = true;
        resolve();
      });
      ws.addEventListener('message', (ev) => {
        try {
          const msg = JSON.parse(String(ev.data || ''));
          if (msg.id && this.pending.has(msg.id)) {
            const p = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            clearTimeout(p.timer);
            if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'));
            else p.resolve(msg.result);
          }
        } catch {
          // ignore
        }
      });
      const onClose = () => {
        clearTimeout(timer);
        reject(new Error('CDP WS closed'));
        this.connected = false;
        for (const [, p] of this.pending) {
          clearTimeout(p.timer);
          p.reject(new Error('CDP WS closed'));
        }
        this.pending.clear();
      };
      ws.addEventListener('close', onClose);
      ws.addEventListener('error', (err) => {
        onClose();
        reject(err?.error || new Error('CDP WS error'));
      });
    }).finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  async evaluate(expression, timeoutMs = 2500) {
    await this.ensureConnected();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('CDP Runtime.evaluate timeout'));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { timer, resolve, reject });
      this.ws.send(
        JSON.stringify({
          id,
          method: 'Runtime.evaluate',
          params: {
            expression,
            returnByValue: true,
            awaitPromise: false,
          },
        })
      );
    });
  }

  close() {
    this.connected = false;
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
    this.ws = null;
  }
}

export class CdpCapsuleInjector {
  constructor({ hub, httpBridge }) {
    this.hub = hub;
    this.httpBridge = httpBridge;
    this._sessions = new Map(); // wsUrl -> CdpSession
    this._syncTimer = null;
    this._rpcTimer = null;
    this._syncing = false;
    this._draining = null;
    this._disposed = false;
    this._lastQuotaRefresh = null;
    this._overlayCache = { mtimeMs: 0, code: '', version: '' };
  }

  start() {
    if (this._syncTimer) return;
    this._disposed = false;
    void this.syncNow().catch(() => {});
    this._syncTimer = setInterval(() => void this.syncNow().catch(() => {}), 1500);
    this._syncTimer.unref?.();
    this._rpcTimer = setInterval(() => void this._drainRpcQueues(), 350);
    this._rpcTimer.unref?.();
  }

  _loadOverlaySource() {
    if (!existsSync(OVERLAY_JS_PATH)) return null;
    const st = statSync(OVERLAY_JS_PATH);
    if (st.mtimeMs !== this._overlayCache.mtimeMs || !this._overlayCache.code) {
      this._overlayCache = {
        mtimeMs: st.mtimeMs,
        code: readFileSync(OVERLAY_JS_PATH, 'utf8'),
        version: `1.6.1:${Math.round(st.mtimeMs)}`,
      };
    }
    return this._overlayCache;
  }

  async _discoverTargets() {
    const out = [];
    const seenWs = new Set();
    for (const portFile of getDevToolsPortFiles()) {
      if (!existsSync(portFile)) continue;
      try {
        const lines = readFileSync(portFile, 'utf8').split(/\r?\n/);
        const port = Number(String(lines[0] || '').trim());
        const expectedPath = String(lines[1] || '').trim();
        if (!Number.isInteger(port) || port <= 0) continue;
        const ver = await fetchLocalJson(port, '/json/version', 800);
        if (expectedPath && ver?.webSocketDebuggerUrl) {
          const parsed = new URL(ver.webSocketDebuggerUrl);
          if (parsed.pathname !== expectedPath) continue;
        }
        const list = await fetchLocalJson(port, '/json/list', 1000);
        if (!Array.isArray(list)) continue;
        for (const t of list) {
          if (isAntigravityMainTarget(t) && !seenWs.has(t.webSocketDebuggerUrl)) {
            seenWs.add(t.webSocketDebuggerUrl);
            out.push({ wsUrl: t.webSocketDebuggerUrl, title: t.title || '', url: t.url || '' });
          }
        }
      } catch {
        // ignore stale or unreachable port
      }
    }
    return out;
  }

  async syncNow() {
    if (this._syncing || this._disposed) return;
    this._syncing = true;
    try {
      const targets = await this._discoverTargets();
      const liveWs = new Set(targets.map((t) => t.wsUrl));

      for (const [wsUrl, sess] of this._sessions.entries()) {
        if (!liveWs.has(wsUrl)) {
          sess.close();
          this._sessions.delete(wsUrl);
        }
      }

      // Drain before metadata upserts so a just-created conversation can still be
      // distinguished from an existing conversation when promoting a pending toggle.
      await this._draining;
      await this._drainRpcQueues({ waitForQuota: false });

      const probeExpr = `(() => {
        const ov = window[${JSON.stringify(OVERLAY_GLOBAL_KEY)}];
        return {
          mounted: Boolean(ov), version: String(ov?.version || ''),
          hasFocus: Boolean(document.hasFocus?.()), visible: document.visibilityState === 'visible'
        };
      })()`;
      const pages = await Promise.all(targets.map(async (t) => {
        const cid = getTargetConversationId(t.url);
        let sess = this._sessions.get(t.wsUrl);
        const prevCid = sess ? sess.conversationId : undefined;
        if (!sess) {
          sess = new CdpSession(t.wsUrl);
          this._sessions.set(t.wsUrl, sess);
        }
        const meta = cid && parseConversationTitle(t.title);
        sess.conversationId = cid;
        try {
          const res = await sess.evaluate(probeExpr, 1200);
          return { cid, sess, probe: res?.result?.value, prevCid, meta };
        } catch {
          sess.close();
          this._sessions.delete(t.wsUrl);
          return { cid, prevCid, meta };
        }
      }));
      // A timer may already be dispatching a click. Also take requests queued since that drain began.
      await this._draining;
      await this._drainRpcQueues({ waitForQuota: false });
      for (const { cid, prevCid, meta } of pages) {
        if (!cid) continue;
        if (prevCid === null) this.hub.claimPendingNewConversationAccess?.(cid);
        try {
          this.hub.upsertConversationMeta(cid, meta || {});
        } catch {
          // Retry the title on the next sync while continuing to track window focus.
        }
      }
      const primaryConvId = pages.find((p) => p.cid)?.cid;
      const chosenCid = pages.find((p) => p.cid && p.probe?.hasFocus)?.cid
        || pages.find((p) => p.cid && p.probe?.visible)?.cid || primaryConvId;
      if (chosenCid) this.hub.setActiveConversation(chosenCid);

      const settings = this.hub.store.getSettings();
      if (!settings.enableWindowOverlay || settings.capsuleDockMode === 'sidebar') {
        if (pages.some((p) => p.probe?.mounted)) await this._disposeTargets();
        return;
      }
      const overlay = this._loadOverlaySource();
      if (!overlay || !pages.some((p) => p.sess)) return;

      const bridgeCfg = {
        transport: 'cdp',
        version: overlay.version,
      };

      const useCapsuleSnapshot = typeof this.hub.getCapsuleSnapshot === 'function';
      let snapshot;
      try {
        snapshot = useCapsuleSnapshot ? await this.hub.getCapsuleSnapshot() : await this.hub.getState({ historyLimit: 40 });
      } catch { return; }
      if (!snapshot) return;
      const { conversationStates = {}, configDefaults, quota } = snapshot;
      const snapshotAt = Date.now();
      if (useCapsuleSnapshot && chosenCid && typeof this.hub.warmMetadata === 'function') {
        // The lightweight snapshot only reads cached quota.
        const key = this.hub.resolveEffectiveParams({ conversationId: chosenCid })?.provider || chosenCid;
        if (this._lastQuotaRefresh?.key !== key || snapshotAt - this._lastQuotaRefresh.at >= QUOTA_REFRESH_MS) {
          this._lastQuotaRefresh = { key, at: snapshotAt };
          void Promise.resolve().then(() => this.hub.warmMetadata({ conversationId: chosenCid })).catch(() => {});
        }
      }
      const defaultStepCodeEnabled = snapshot.settings?.defaultStepCodeEnabled ?? settings.defaultStepCodeEnabled;
      const capsuleConversations = Object.fromEntries(Object.entries(conversationStates).map(([id, c]) => [id, {
        enabled: c.enabled ?? c.initialEnabled ?? defaultStepCodeEnabled,
        capsuleHidden: Boolean(c.capsuleHidden),
        updatedAt: c.updatedAt,
        effectiveModel: c.effectiveModel ?? c.model,
        effectiveReasoningEffort: c.effectiveReasoningEffort ?? c.reasoningEffort,
        effectiveSandbox: c.effectiveSandbox ?? c.sandbox,
        agentAutoModel: c.agentAutoModel ?? c.model === '__agent_auto__',
        agentAutoReasoningEffort: c.agentAutoReasoningEffort ?? c.reasoningEffort === '__agent_auto__',
        maxAutoReasoningEffort: c.maxAutoReasoningEffort,
        autoMaxReasoningEffort: c.autoMaxReasoningEffort ?? null,
      }]));
      const activeJobs = (snapshot.activeJobs || []).map((job) => ({
        jobId: job.jobId, conversationId: job.conversationId, model: job.model, reasoningEffort: job.reasoningEffort,
        modelFullId: job.modelFullId, selectionSource: job.selectionSource || null, autoSelected: job.autoSelected || null,
        phase: job.phase, lastStep: job.lastStep, startedAt: job.startedAt ?? job.createdAt, durationMs: job.durationMs,
        liveTokPerSec: Number(job.liveTokPerSec ?? job.speed?.liveTokPerSec) || 0,
        avgTokPerSec: Number(job.avgTokPerSec ?? job.speed?.avgTokPerSec) || 0,
      }));
      const history = (snapshot.history || []).map(({ conversationId, status, finishedAt }) => ({ conversationId, status, finishedAt }));
      const recentFailures = (snapshot.recentFailures || []).map(({ conversationId, status, finishedAt, error }) => ({
        conversationId, status, finishedAt, error: typeof error === 'string' ? error.slice(0, 260) : null,
      }));
      await Promise.all(
        pages.map(async ({ cid, sess, probe }) => {
          if (!sess) return;
          try {
            const effectiveDefaults = this.hub.resolveEffectiveParams({ conversationId: cid });
            const quotaForPage = cid === chosenCid ? quota : this.hub.providerState?.(cid)?.cache?.latest;
            const quotaProvider = quotaForPage?.provider || (cid === chosenCid
              ? snapshot.providerConfig?.provider || snapshot.effectiveDefaults?.provider
              : null) || effectiveDefaults?.provider || configDefaults?.defaultProvider;
            const state = {
              settings: { uiTheme: snapshot.settings?.uiTheme ?? settings.uiTheme, capsuleDockMode: settings.capsuleDockMode,
                enableWindowOverlay: settings.enableWindowOverlay !== false,
                defaultStepCodeEnabled, defaultModel: settings.defaultModel,
                defaultReasoningEffort: settings.defaultReasoningEffort, autoMaxReasoningEffort: settings.autoMaxReasoningEffort || 'max' },
              conversationStates: capsuleConversations, configDefaults,
              activeJobs, history, recentFailures, snapshotAt,
              quota: quotaForPage ? { ...quotaForPage, provider: quotaProvider } : null,
              quotaConversationId: cid,
              pendingNewConversationAccess: snapshot.pendingNewConversationAccess
                ?? this.hub.getPendingNewConversationAccess?.() ?? null,
              stepcodeAccess: cid
                ? this.hub.getConversationAccess(cid)
                : this.hub.getPendingAccessView?.() || { enabled: defaultStepCodeEnabled, conversationId: null,
                  scope: 'default', defaultStepCodeEnabled },
              effectiveDefaults,
            };
            if (!probe?.mounted || probe.version !== overlay.version) {
              const initExpr = `(() => {
                try {
                  window[${JSON.stringify(BRIDGE_CONFIG_KEY)}] = Object.assign(
                    window[${JSON.stringify(BRIDGE_CONFIG_KEY)}] || {},
                    ${JSON.stringify(bridgeCfg)}
                  );
                } catch {}
                ${overlay.code}
                try {
                  window[${JSON.stringify(OVERLAY_GLOBAL_KEY)}]?.updateState?.(${JSON.stringify(state)});
                } catch {}
                return true;
              })()`;
              await sess.evaluate(initExpr, 2500);
            } else {
              const updateExpr = `(() => {
                try {
                  const cfg = window[${JSON.stringify(BRIDGE_CONFIG_KEY)}] || {};
                  cfg.transport = 'cdp';
                  window[${JSON.stringify(BRIDGE_CONFIG_KEY)}] = cfg;
                  window[${JSON.stringify(OVERLAY_GLOBAL_KEY)}]?.updateState?.(${JSON.stringify(state)});
                } catch {}
              })()`;
              await sess.evaluate(updateExpr, 1500);
            }
          } catch {
            // drop broken session so next tick reconnects cleanly
            sess.close();
            this._sessions.delete(sess.wsUrl);
          }
        })
      );
    } finally {
      this._syncing = false;
    }
  }

  async _replyToCapsule(sess, req, conversationId) {
    let response;
    let disposeAfterReply = false;
    try {
      if (req.expiresAt && Date.now() > req.expiresAt) {
        throw Object.assign(new Error('请求已超时，请重试。'), { statusCode: 408 });
      }
      const parsedUrl = new URL(String(req.path || ''), 'http://127.0.0.1');
      if (req.method !== 'POST') throw new Error('Unsupported capsule request');
      let data;
      if (parsedUrl.pathname === '/api/refresh') {
        if (req.body?.conversationId !== undefined && req.body.conversationId !== conversationId) {
          throw new Error('当前窗口对话已改变，请重试。');
        }
        const { quota, effectiveDefaults, configDefaults, providerConfig } = await this.httpBridge.dispatchApi('POST', '/api/refresh', {}, {
          conversationId: conversationId || undefined,
        });
        const provider = quota?.provider || providerConfig?.provider || effectiveDefaults?.provider;
        data = { quota: quota && { ...quota, provider }, effectiveDefaults, configDefaults };
      } else if (parsedUrl.pathname === '/api/access') {
        if (typeof req.body?.enabled !== 'boolean') throw new Error('当前窗口对话已改变，请重试。');
        if (req.body?.pendingNewConversation === true) {
          if (!conversationId) {
            const result = await this.httpBridge.dispatchApi('POST', '/api/access', {}, {
              pendingNewConversation: true, enabled: req.body.enabled,
            });
            data = { stepcodeAccess: result.stepcodeAccess, pendingNewConversationAccess: result.pendingNewConversationAccess,
              settings: result.settings };
          } else if (!this.hub.store?.getConversationState?.(conversationId)) {
            const result = await this.httpBridge.dispatchApi('POST', '/api/access', {}, {
              conversationId, enabled: req.body.enabled, claimPending: true,
            });
            data = { stepcodeAccess: result.stepcodeAccess, pendingNewConversationAccess: result.pendingNewConversationAccess,
              effectiveDefaults: result.effectiveDefaults,
              conversationStates: { [conversationId]: result.conversationStates[conversationId] } };
          } else {
            const result = await this.httpBridge.dispatchApi('POST', '/api/access', {}, {
              pendingNewConversation: true, enabled: req.body.enabled,
            });
            data = { stepcodeAccess: result.stepcodeAccess, pendingNewConversationAccess: result.pendingNewConversationAccess,
              settings: result.settings };
          }
        } else {
          if (!conversationId || req.body?.conversationId !== conversationId) {
            throw new Error('当前窗口对话已改变，请重试。');
          }
          const result = await this.httpBridge.dispatchApi('POST', '/api/access', {}, {
            conversationId, enabled: req.body.enabled, claimPending: Boolean(req.body?.claimPending),
          });
          data = { stepcodeAccess: result.stepcodeAccess, pendingNewConversationAccess: result.pendingNewConversationAccess,
            effectiveDefaults: result.effectiveDefaults,
            conversationStates: { [conversationId]: result.conversationStates[conversationId] } };
        }
      } else if (parsedUrl.pathname === '/api/capsule-visibility') {
        if (typeof req.body?.visible !== 'boolean') throw Object.assign(new Error('visible must be a boolean'), { statusCode: 400 });
        if (req.body?.conversationId !== undefined && req.body.conversationId !== conversationId) {
          throw new Error('当前窗口对话已改变，请重试。');
        }
        const targetCid = req.body?.conversationId ?? conversationId ?? null;
        const result = await this.httpBridge.dispatchApi('POST', '/api/capsule-visibility', {}, {
          conversationId: targetCid, visible: req.body.visible,
        });
        data = { scope: result.scope, conversationId: targetCid, visible: result.visible,
          capsuleHidden: result.capsuleHidden, settings: result.settings,
          ...(targetCid && result.conversationStates?.[targetCid]
            ? { conversationStates: { [targetCid]: result.conversationStates[targetCid] } } : {}) };
        disposeAfterReply = result.scope !== 'conversation' && req.body.visible === false;
      } else {
        throw new Error('Unsupported capsule request');
      }
      response = { id: req.id, ok: true, status: 200, data };
    } catch (err) {
      response = { id: req.id, ok: false, status: Number(err?.statusCode) || 500,
        error: this.hub.privacy.text(err?.message || 'API error') };
    }
    if (this._disposed || !sess.connected) return;
    const expr = `window[${JSON.stringify(OVERLAY_GLOBAL_KEY)}]?.deliverRpcResponses?.(${JSON.stringify([response])})`;
    await sess.evaluate(expr, 1200).catch(() => {});
    if (disposeAfterReply) void this._disposeTargets();
  }

  async _drainRpcQueues({ waitForQuota = true } = {}) {
    if (this._draining) return this._draining;
    if (this._disposed || this._sessions.size === 0) return;
    const quotaReplies = [];
    try {
      this._draining = Promise.all(
        Array.from(this._sessions.values()).map(async (sess) => {
          if (!sess.connected) return;
          try {
            const takeExpr = `(() => {
              const cfg = window[${JSON.stringify(BRIDGE_CONFIG_KEY)}];
              if (!cfg || !Array.isArray(cfg.rpcQueue) || cfg.rpcQueue.length === 0) return null;
              return { href: location.href, requests: cfg.rpcQueue.splice(0) };
            })()`;
            const res = await sess.evaluate(takeExpr, 1000);
            const batch = res?.result?.value;
            const reqs = batch?.requests;
            if (!Array.isArray(reqs) || reqs.length === 0) return;
            const conversationId = getTargetConversationId(batch.href);
            sess.conversationId = conversationId;
            for (const req of reqs) {
              if (!req || typeof req !== 'object') continue;
              const reply = this._replyToCapsule(sess, req, conversationId);
              // A slow billing endpoint must leave the access switch and live job snapshots responsive.
              if (req.path === '/api/refresh' && req.method === 'POST') quotaReplies.push(reply);
              else await reply;
            }
          } catch {
            // ignore transient page busy states
          }
        })
      );
      await this._draining;
    } finally {
      this._draining = null;
    }
    if (waitForQuota) await Promise.all(quotaReplies);
  }

  async _disposeTargets() {
    const expr = `(() => { try { window[${JSON.stringify(OVERLAY_GLOBAL_KEY)}]?.dispose?.(); } catch {} })()`;
    await Promise.all(
      Array.from(this._sessions.values()).map((s) => s.evaluate(expr, 800).catch(() => {}))
    );
  }

  async dispose() {
    this._disposed = true;
    clearInterval(this._syncTimer);
    clearInterval(this._rpcTimer);
    this._syncTimer = null;
    this._rpcTimer = null;
    await this._disposeTargets();
    for (const sess of this._sessions.values()) {
      sess.close();
    }
    this._sessions.clear();
  }
}
