/**
 * @fileoverview Protected loopback HTTP API server for AGY-StepCode-Bridge (Sidecar & MCP backend).
 */

import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';

const MAX_BODY_BYTES = 2 * 1024 * 1024;

function isAllowedOrigin(origin) {
  if (!origin) return true;
  return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(origin) ||
    /^(plugin|vscode-webview):\/\//i.test(origin);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (c) => {
      total += c.length;
      if (total > MAX_BODY_BYTES) {
        req.destroy(new Error('Request body too large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(Object.assign(new Error('Invalid JSON body'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

export class HttpBridgeServer {
  constructor({ hub, onClientHeartbeat = null, onSettingsChanged = null } = {}) {
    this.hub = hub;
    this.onClientHeartbeat = onClientHeartbeat;
    this.onSettingsChanged = onSettingsChanged;
    this.token = randomBytes(32).toString('hex');
    this.port = 0;
    this._server = null;
  }

  get baseUrl() {
    return `http://127.0.0.1:${this.port}`;
  }

  async start() {
    if (this._server) return { port: this.port, token: this.token };
    const server = createServer((req, res) => {
      void this._handleHttp(req, res);
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    this._server = server;
    this.port = server.address().port;
    return { port: this.port, token: this.token };
  }

  async stop() {
    if (!this._server) return;
    const srv = this._server;
    this._server = null;
    await new Promise((resolve) => srv.close(() => resolve()));
  }

  async dispatchApi(method, pathname, queryObj = {}, bodyObj = {}) {
    const upper = String(method || 'GET').toUpperCase();

    if (upper === 'GET' && pathname === '/api/ping') {
      return {
        ok: true,
        pid: process.pid,
        port: this.port,
        version: '1.6.1',
      };
    }

    if (upper === 'GET' && pathname === '/api/state') {
      return this.hub.getState({
        historyLimit: queryObj.limit ? Number(queryObj.limit) : undefined,
        search: queryObj.search || '',
        model: queryObj.model || '',
        conversationId: queryObj.conversationId || null,
        workspacePath: queryObj.workspacePath || null,
        conversationTitle: queryObj.conversationTitle || null,
        view: queryObj.view || '',
      });
    }

    if (upper === 'GET' && pathname === '/api/models') {
      return this.hub.getModelsAndQuota({
        force: queryObj.force === '1' || queryObj.force === 'true',
        conversationId: queryObj.conversationId || null,
      });
    }

    if (upper === 'GET' && pathname === '/api/job') {
      const id = String(queryObj.id || '').trim();
      if (!id) throw new Error('Missing job id');
      const job = this.hub.getJobDetail(id);
      if (!job) {
        const err = new Error(`Job not found: ${id}`);
        err.statusCode = 404;
        throw err;
      }
      return { ok: true, job };
    }

    if (upper === 'POST' && pathname === '/api/provider-config') return this.hub.updateProviderConfig(bodyObj);

    if (upper === 'POST' && pathname === '/api/settings') {
      const cid = bodyObj?.conversationId || queryObj.conversationId;
      if (bodyObj?.capsuleVisibility && typeof bodyObj.capsuleVisibility === 'object') {
        if (typeof bodyObj.capsuleVisibility.visible !== 'boolean') {
          throw Object.assign(new Error('visible must be a boolean'), { statusCode: 400 });
        }
        const res = await this.hub.setCapsuleVisibility({
          visible: bodyObj.capsuleVisibility.visible,
          conversationId: bodyObj.capsuleVisibility.conversationId || cid || null,
        });
        await this.onSettingsChanged?.();
        return res;
      }
      if ((cid || bodyObj?.conversationState !== undefined) && !bodyObj?.access) {
        const patch = bodyObj?.conversationState || bodyObj?.settings || {};
        const res = await this.hub.updateConversationState(cid, patch, {
          setAsDefault: Boolean(bodyObj?.setAsDefault), syncNow: Boolean(bodyObj?.syncNow),
        });
        if (Object.hasOwn(patch, 'capsuleHidden')) await this.onSettingsChanged?.();
        return res;
      }
      if (bodyObj?.access && typeof bodyObj.access === 'object') {
        const accessRes = this.hub.setConversationAccess({
          conversationId: bodyObj.access.conversationId || cid || null,
          enabled: typeof bodyObj.access.enabled === 'boolean' ? bodyObj.access.enabled : undefined,
          defaultStepCodeEnabled:
            typeof bodyObj.access.defaultStepCodeEnabled === 'boolean'
              ? bodyObj.access.defaultStepCodeEnabled
              : undefined,
          pendingNewConversation: bodyObj.access.pendingNewConversation === true,
          claimPending: Boolean(bodyObj.access.claimPending),
        });
        if (bodyObj.access.pendingNewConversation === true) await this.onSettingsChanged?.();
        return { ok: true, ...accessRes };
      }
      const patch = bodyObj?.settings || bodyObj || {};
      const syncNow = Boolean(bodyObj?.syncNow);
      const res = await this.hub.updateSettings(patch, { syncNow });
      await this.onSettingsChanged?.();
      return { ok: true, ...res };
    }

    if (upper === 'POST' && pathname === '/api/capsule-visibility') {
      if (typeof bodyObj?.visible !== 'boolean') throw Object.assign(new Error('visible must be a boolean'), { statusCode: 400 });
      const res = await this.hub.setCapsuleVisibility({
        visible: bodyObj.visible,
        conversationId: bodyObj?.conversationId || queryObj.conversationId || null,
      });
      await this.onSettingsChanged?.();
      return res;
    }

    if (upper === 'POST' && pathname === '/api/access') {
      const res = this.hub.setConversationAccess({
        conversationId: bodyObj?.conversationId || queryObj.conversationId || null,
        enabled: typeof bodyObj?.enabled === 'boolean' ? bodyObj.enabled : undefined,
        defaultStepCodeEnabled:
          typeof bodyObj?.defaultStepCodeEnabled === 'boolean' ? bodyObj.defaultStepCodeEnabled : undefined,
        pendingNewConversation: bodyObj?.pendingNewConversation === true,
        claimPending: Boolean(bodyObj?.claimPending),
      });
      if (bodyObj?.pendingNewConversation === true) await this.onSettingsChanged?.();
      return { ok: true, ...res };
    }

    if (upper === 'POST' && pathname === '/api/sync-config') {
      const cid = bodyObj?.conversationId || queryObj.conversationId;
      const res = await this.hub.syncSettingsToConfigToml(cid ? this.hub.resolveEffectiveParams({ conversationId: cid }) : undefined);
      return { ok: true, ...res };
    }

    if (upper === 'POST' && pathname === '/api/refresh') {
      const res = await this.hub.getModelsAndQuota({
        force: true, forceRefresh: true, conversationId: bodyObj?.conversationId || queryObj.conversationId,
      });
      return { ok: true, ...res };
    }

    if (upper === 'POST' && pathname === '/api/test-connection') {
      return this.hub.testConnection({ conversationId: bodyObj?.conversationId });
    }

    if (upper === 'POST' && pathname === '/api/run') {
      return this.hub.startAndWaitJob(bodyObj || {});
    }

    if (upper === 'POST' && pathname === '/api/wait') {
      const jobId = String(bodyObj?.jobId || '').trim();
      if (!jobId) throw new Error('jobId is required');
      return this.hub.waitJob(jobId, {
        conversationId: bodyObj?.conversationId,
        waitSec: bodyObj?.waitSec,
        steer: bodyObj?.steer,
        cancel: Boolean(bodyObj?.cancel),
      });
    }

    if (upper === 'POST' && pathname === '/api/steer') {
      const jobId = String(bodyObj?.jobId || '').trim();
      const steer = String(bodyObj?.steer || '').trim();
      if (!jobId || !steer) throw new Error('jobId and steer are required');
      return this.hub.waitJob(jobId, { steer, waitSec: 0, conversationId: bodyObj.conversationId });
    }

    if (upper === 'POST' && pathname === '/api/cancel') {
      const jobId = String(bodyObj?.jobId || '').trim();
      if (!jobId) throw new Error('jobId is required');
      return this.hub.waitJob(jobId, { cancel: true, waitSec: 0, conversationId: bodyObj.conversationId });
    }

    if (upper === 'POST' && pathname === '/api/thread') {
      return this.hub.manageThread(bodyObj || {});
    }

    if (upper === 'POST' && pathname === '/api/read-slice') {
      return this.hub.readSlice(bodyObj);
    }

    if (upper === 'POST' && pathname === '/api/history/clear') {
      this.hub.store.clearHistory({ conversationId: bodyObj?.conversationId ?? queryObj.conversationId });
      return { ok: true };
    }

    if (upper === 'POST' && pathname === '/api/client-heartbeat') {
      this.onClientHeartbeat?.(bodyObj || {});
      return { ok: true };
    }

    const err = new Error(`Not found: ${upper} ${pathname}`);
    err.statusCode = 404;
    throw err;
  }

  async _handleHttp(req, res) {
    const origin = String(req.headers.origin || '').trim();
    if (origin && !isAllowedOrigin(origin)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Forbidden origin' }));
      return;
    }

    const corsHeaders = {
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      ...(origin ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {}),
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-Bridge-Token',
      'Access-Control-Allow-Private-Network': 'true',
    };

    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders);
      res.end();
      return;
    }

    let url;
    try {
      url = new URL(req.url || '/', `http://127.0.0.1:${this.port}`);
    } catch {
      res.writeHead(400, corsHeaders);
      res.end('Bad request');
      return;
    }

    const providedToken = String(req.headers['x-bridge-token'] || '').trim();

    if (!url.pathname.startsWith('/api/')) {
      res.writeHead(404, { ...corsHeaders, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Standalone web UI is disabled; use the Antigravity right sidecar panel.' }));
      return;
    }

    if (providedToken !== this.token) {
      res.writeHead(401, { ...corsHeaders, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }

    try {
      const queryObj = {};
      for (const [k, v] of url.searchParams.entries()) {
        if (k !== 'token') queryObj[k] = v;
      }
      const bodyObj = req.method === 'POST' ? await readJsonBody(req) : {};
      const result = await this.dispatchApi(req.method, url.pathname, queryObj, bodyObj);
      res.writeHead(200, { ...corsHeaders, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(this.hub.privacy.clean(result)));
    } catch (err) {
      const status = Number(err?.statusCode) || 400;
      res.writeHead(status, { ...corsHeaders, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: this.hub.privacy.text(err?.message || 'Internal error') }));
    }
  }
}
