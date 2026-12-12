/**
 * @fileoverview Protected loopback HTTP API server for AGY-StepCode-Bridge (Sidecar & MCP backend).
 */

import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { apiError, retryTransient } from './paths.mjs';

const flag = (v) => v === true || v === 'true' || v === '1';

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

    const params = { ...queryObj, ...bodyObj };
    const access = async (p) => {
      const result = await retryTransient(() => this.hub.setConversationAccess(p));
      await this.onSettingsChanged?.();
      return result;
    };
    const visibility = async (p) => {
      const result = await retryTransient(() => this.hub.setCapsuleVisibility(p));
      await this.onSettingsChanged?.();
      return result;
    };
    if (upper === 'GET') {
      switch (pathname) {
        case '/api/ping': return { ok: true, pid: process.pid, port: this.port, version: '2.2.2', protocolVersion: 2,
          instanceId: this.hub.instanceId, bootGen: this.hub.bootGen, processBirth: this.hub.processBirth, draining: this.hub.draining,
          drainDeadline: this.hub.drainDeadline, activeJobs: this.hub.runner.jobs.size };
        case '/api/capability': return this.hub.capability(queryObj);
        case '/api/models': return this.hub.getModelsAndQuota({ ...queryObj, compact: flag(queryObj.compact),
          force: flag(queryObj.force) || flag(queryObj.forceRefresh) });
        case '/api/state': return this.hub.getState(queryObj);
        case '/api/history': return this.hub.getHistory(queryObj);
        case '/api/job': {
          const id = String(queryObj.id || queryObj.jobId || '').trim();
          if (!id) throw apiError('JOB_REQUIRED', '请提供任务 id。');
          const options = { ...queryObj, includeFullOutput: flag(queryObj.includeFullOutput), includeDiff: flag(queryObj.includeDiff) };
          if (queryObj.conversationId || queryObj.windowId || queryObj.cwd || queryObj.draftId || queryObj.conversationId === '') {
            const cid = this.hub.resolveTargetConversationId(queryObj, true);
            if (this.hub.store.getJob(id, {})?.conversationId !== cid) throw apiError('JOB_NOT_FOUND', '当前对话中找不到该任务。', { jobId: id }, 404);
          }
          const job = this.hub.getJobDetail(id, options);
          if (!job) throw apiError('JOB_NOT_FOUND', '找不到任务。', { jobId: id }, 404);
          return job.unchanged || job.step ? { ok: true, ...job } : { ok: true, revision: job.revision, job };
        }
      }
    }
    if (upper === 'POST') {
      switch (pathname) {
        case '/api/window': return retryTransient(() => this.hub.registerWindow(params));
        case '/api/provider-config': return this.hub.updateProviderConfig(params);
        case '/api/provider/select': return this.hub.selectProvider(params);
        case '/api/capsule-visibility': return visibility(params);
        case '/api/access': return access(params);
        case '/api/settings': {
          if (params.capsuleVisibility) return visibility({ ...params, ...params.capsuleVisibility });
          if (params.access) return access({ ...params, ...params.access });
          let result;
          if (params.conversationId || params.conversationState !== undefined) {
            const cid = this.hub.resolveTargetConversationId(params, true);
            result = await retryTransient(() => this.hub.updateConversationState(cid, params.conversationState || params.settings || {},
              { setAsDefault: params.setAsDefault === true, syncToGlobal: params.syncToGlobal === true, syncNow: params.syncNow === true }));
          } else result = await retryTransient(() => this.hub.updateSettings(params.settings || bodyObj, { syncNow: params.syncNow === true, syncToGlobal: params.syncToGlobal === true, context: params }));
          await this.onSettingsChanged?.();
          return result;
        }
        case '/api/sync-config': {
          const cid = this.hub.resolveTargetConversationId(params);
          return { ok: true, ...await retryTransient(() => this.hub.syncSettingsToConfigToml(this.hub.resolveEffectiveParams({ conversationId: cid }), { syncToGlobal: params.syncToGlobal === true })) };
        }
        case '/api/refresh': return this.hub.getModelsAndQuota({ ...params, force: true, forceRefresh: true });
        case '/api/test-connection': return this.hub.testConnection(params);
        case '/api/run': return this.hub.startAndWaitJob(params);
        case '/api/wait':
        case '/api/steer':
        case '/api/cancel': {
          if (!params.jobId) throw apiError('JOB_REQUIRED', '请提供 jobId。');
          if (pathname === '/api/steer' && !String(params.steer || '').trim()) throw apiError('STEER_REQUIRED', '请提供 steer。');
          return this.hub.waitJob(params.jobId, { ...params, ...(pathname === '/api/wait' ? {} : { waitSec: 0, cancel: pathname === '/api/cancel' }) });
        }
        case '/api/thread': return this.hub.manageThread(params);
        case '/api/read-slice': return this.hub.readSlice(params);
        case '/api/history/clear': {
          const cid = params.scope === 'all' ? null : this.hub.resolveTargetConversationId(params, true);
          this.hub.store.clearHistory({ conversationId: cid });
          return { ok: true };
        }
        case '/api/client-heartbeat': this.onClientHeartbeat?.(bodyObj); return { ok: true };
      }
    }
    const err = new Error(`Not found: ${upper} ${pathname}`);
    err.statusCode = 404;
    throw err;
  }

  async _handleHttp(req, res) {
    const origin = String(req.headers.origin || '').trim();
    if (origin && !isAllowedOrigin(origin)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, errorCode: 'FORBIDDEN_ORIGIN', error: 'Forbidden origin' }));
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
      res.end(JSON.stringify({ ok: false, errorCode: 'UNAUTHORIZED', error: 'Unauthorized' }));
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
      res.end(JSON.stringify(this.hub.privacy.clean({ ok: false, error: err?.message || 'Internal error', errorCode: err.errorCode || err.code || 'REQUEST_FAILED', details: err.details })));
    }
  }
}
