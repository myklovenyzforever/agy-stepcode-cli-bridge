import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = join(HERE, 'web');
const ASSETS_DIR = join(HERE, '..', '..', 'assets');

export function registerPanelRoutes(app, Response, hubClient) {
  function readWebAsset(filename) {
    return readFileSync(join(WEB_DIR, filename), 'utf8');
  }

  app.page('/', () => {
    let html = readWebAsset('index.html');
    const bootScript = `<script>window.__AGY_BRIDGE_BOOT__={mode:"sidecar"};</script>`;
    html = html.replace('<!--AGY_BRIDGE_BOOT-->', `${bootScript}\n<script src="/preload.js"></script>`);
    return new Response(html, {
      contentType: 'text/html; charset=utf-8',
      headers: { 'Cache-Control': 'no-store' },
    });
  });

  const modules = ['state-sync.js', 'markdown-diff.js', 'accounts-settings.js', 'job-inspector.js', 'history-threads.js'];
  function buildPanelBundle() {
    return [
      "'use strict';",
      ...modules.map((name) => `${readWebAsset(join('modules', name))}\n//# sourceURL=/modules/${name}`),
      `${readWebAsset('app.js')}\n//# sourceURL=/app.js`,
    ].join('\n\n');
  }

  app.page('/app.js', () => new Response(buildPanelBundle(), {
    contentType: 'application/javascript; charset=utf-8',
    headers: { 'Cache-Control': 'no-store' },
  }));

  for (const name of modules) {
    app.page('/modules/' + name, () => new Response(readWebAsset(join('modules', name)), {
      contentType: 'application/javascript; charset=utf-8',
      headers: { 'Cache-Control': 'no-store' },
    }));
  }

  app.page('/styles.css', () => new Response(readWebAsset('styles.css'), {
    contentType: 'text/css; charset=utf-8',
    headers: { 'Cache-Control': 'no-store' },
  }));

  app.page('/logo.svg', () => {
    const logoPath = join(ASSETS_DIR, 'logo.svg');
    const svg = existsSync(logoPath) ? readFileSync(logoPath, 'utf8') : '';
    return new Response(svg, {
      contentType: 'image/svg+xml',
      headers: { 'Cache-Control': 'no-store' },
    });
  });

  const GET_ROUTES = ['/api/ping', '/api/state', '/api/models', '/api/job', '/api/capability', '/api/history'];
  const POST_ROUTES = [
    '/api/settings',
    '/api/window',
    '/api/provider/select',
    '/api/client-heartbeat',
    '/api/capsule-visibility',
    '/api/provider-config',
    '/api/access',
    '/api/sync-config',
    '/api/refresh',
    '/api/test-connection',
    '/api/run',
    '/api/wait',
    '/api/steer',
    '/api/cancel',
    '/api/thread',
    '/api/read-slice',
    '/api/history/clear',
  ];

  async function forward(path, options) {
    try { return await hubClient.callApi(path, options); }
    catch (err) {
      const status = err.statusCode || 503;
      return new Response(JSON.stringify({ ok: false, error: err.message, errorCode: err.errorCode || 'HUB_UNAVAILABLE', details: err.details }),
        { status, contentType: 'application/json; charset=utf-8', headers: { 'Cache-Control': 'no-store' } });
    }
  }

  for (const route of GET_ROUTES) {
    app.api(route, async (data) => {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(data || {})) {
        if (v !== undefined && (v !== null || k === 'conversationId')) qs.set(k, String(v ?? ''));
      }
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      return forward(`${route}${suffix}`, { method: 'GET', timeoutMs: 25_000 });
    }, 'GET');
  }

  for (const route of POST_ROUTES) {
    app.api(route, async (data) => {
      return forward(route, {
        method: 'POST',
        body: data || {},
        timeoutMs: route === '/api/run' || route === '/api/wait' || route === '/api/thread' ? 150_000 : 30_000,
      });
    }, 'POST');
  }
}
