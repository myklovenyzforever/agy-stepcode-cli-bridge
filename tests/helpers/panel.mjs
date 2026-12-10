import { registerPanelRoutes } from '../../sidecars/panel/routes.mjs';
import { listen } from './fixtures.mjs';

// The SDK supplies these three primitives. Run the release handlers, including their allowlist,
// MIME types, query encoding and POST bodies, with the same interface in the loopback server.
export function panelRoutes(callApi) {
  const routes = new Map();
  class SidecarResponse extends Response {
    constructor(body, { contentType, headers, status }) {
      super(body, { status, headers: { 'Content-Type': contentType, ...headers } });
    }
  }
  registerPanelRoutes({
    page: (path, handler) => routes.set('GET ' + path, handler),
    api: (path, handler, method) => routes.set(method + ' ' + path, handler),
  }, SidecarResponse, { callApi });
  return routes;
}

export async function servePanel(callApi, fixtureRoutes = new Map()) {
  const routes = panelRoutes(callApi);
  return listen(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname === '/preload.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript' });
        return res.end('window.sidecar = {};');
      }
      const route = req.method + ' ' + url.pathname;
      const handler = fixtureRoutes.get(route) || routes.get(route);
      if (!handler) { res.writeHead(404); return res.end(); }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const args = chunks.length ? JSON.parse(Buffer.concat(chunks)) : Object.fromEntries(url.searchParams);
      const result = await handler(args);
      const response = result instanceof Response ? result : Response.json(result);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
  });
}
