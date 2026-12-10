import { createHash } from 'node:crypto';
import { listen } from './fixtures.mjs';
import { capsuleWindow } from './capsule-dom.mjs';

export function frame(op, payload, { final = true, masked = false } = {}) {
  const body = Buffer.from(payload);
  const prefix = body.length < 126 ? 2 : body.length < 65536 ? 4 : 10;
  const header = Buffer.alloc(prefix + (masked ? 4 : 0));
  header[0] = (final ? 128 : 0) | op;
  header[1] = (masked ? 128 : 0) | (prefix === 2 ? body.length : prefix === 4 ? 126 : 127);
  if (prefix === 4) header.writeUInt16BE(body.length, 2);
  if (prefix === 10) header.writeBigUInt64BE(BigInt(body.length), 2);
  if (masked) {
    header.set([13, 57, 91, 125], prefix);
    for (let i = 0; i < body.length; i++) body[i] ^= header[prefix + i % 4];
  }
  return Buffer.concat([header, body]);
}

export function upgrade(req, socket) {
  const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
}

export function readFrames(socket, receive) {
  let buf = Buffer.alloc(0);
  socket.on('data', chunk => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const op = buf[0] & 15, masked = (buf[1] & 128) !== 0;
      let n = buf[1] & 127;
      const prefix = n === 126 ? 4 : n === 127 ? 10 : 2;
      const offset = prefix + (masked ? 4 : 0);
      if (buf.length < offset) return;
      if (prefix === 4) n = buf.readUInt16BE(2);
      if (prefix === 10) n = Number(buf.readBigUInt64BE(2));
      if (buf.length < offset + n) return;
      const body = Buffer.from(buf.subarray(offset, offset + n));
      if (masked) for (let i = 0; i < n; i++) body[i] ^= buf[prefix + i % 4];
      buf = buf.subarray(offset + n);
      receive(op, body, masked);
    }
  });
}

// Only simulate CDP domains used by the injector. Evaluate its actual script in each page's
// own VM, and carry binding calls and target lifecycle events over real loopback sockets.
export async function debuggerHost() {
  const pages = new Map(), sockets = new Set(), watchers = new Set(), errors = [];
  const browserPath = '/devtools/browser/fixture';
  let identity = browserPath;
  const http = await listen((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/json/version') res.end(JSON.stringify({ webSocketDebuggerUrl: ws + identity }));
    else res.end(JSON.stringify([...pages.values()].map(page => ({ type: 'page', id: page.id, url: page.location.href,
      webSocketDebuggerUrl: ws + '/devtools/page/' + page.id, title: page.document.title }))));
  });
  const ws = http.url.replace('http:', 'ws:');
  const send = (s, value) => { if (!s.destroyed) s.write(frame(1, JSON.stringify(value))); };
  http.server.on('upgrade', (req, s) => {
    upgrade(req, s);
    sockets.add(s);
    const page = pages.get(req.url.split('/').at(-1));
    page?.sessions.add(s);
    s.on('error', () => {});
    s.on('close', () => { sockets.delete(s); watchers.delete(s); page?.sessions.delete(s); });
    readFrames(s, (op, data) => {
      if (op === 8) { s.end(frame(8, data)); return; }
      if (op !== 1) return;
      const { id, method, params } = JSON.parse(data);
      let result = {};
      if (method === 'Target.setDiscoverTargets') watchers.add(s);
      if (method === 'Page.getFrameTree') result = { frameTree: { frame: { id: 'main', url: page.location.href } } };
      if (method === 'Runtime.enable') send(s, { method: 'Runtime.executionContextCreated',
        params: { context: { id: 1, uniqueId: 'world', auxData: { frameId: 'main', isDefault: true } } } });
      if (method === 'Runtime.addBinding') {
        page.context[params.name] = payload => send(s, { method: 'Runtime.bindingCalled', params: { name: params.name, payload, executionContextId: 1 } });
      }
      if (method === 'Runtime.evaluate') {
        try {
          if (page.failEvaluation) throw new Error('fixture page exception');
          result = { result: { value: page.evaluate(params.expression) } };
        } catch (error) {
          errors.push(error.message);
          result = { exceptionDetails: { text: error.message } };
        }
      }
      send(s, { id, result });
    });
  });
  function add(id, route = '/new', fixture = {}) {
    const page = capsuleWindow(http.url + route, fixture);
    Object.assign(page, { id, sessions: new Set() });
    pages.set(id, page);
    for (const s of watchers) send(s, { method: 'Target.targetCreated', params: { targetInfo: { type: 'page', targetId: id, url: page.location.href } } });
    return page;
  }
  function navigate(page, path) {
    page.location.pathname = path;
    for (const s of page.sessions) send(s, { method: 'Page.navigatedWithinDocument', params: { frameId: 'main', url: page.location.href } });
  }
  return { portFile: new URL(http.url).port + '\n' + browserPath, add, navigate, errors,
    changeIdentity(value) { identity = value; },
    async close() {
      for (const page of pages.values()) page.overlay?.dispose();
      for (const s of sockets) s.destroy();
      await http.close();
    } };
}
