import { createHash, randomBytes } from 'node:crypto';
import { request } from 'node:http';

// Early Node 20 releases do not expose the built-in WebSocket. CDP needs only
// text messages over a loopback HTTP upgrade, plus fragmentation, ping and close.
export class LoopbackSocket extends EventTarget {
  static OPEN = 1;

  constructor(address) {
    super();
    this.readyState = 0;
    this.buffer = Buffer.alloc(0);
    this.parts = [];
    this.length = 0;
    const url = new URL(address);
    if (url.protocol !== 'ws:' || !['127.0.0.1','localhost','[::1]'].includes(url.hostname)) throw new Error('CDP requires loopback WebSocket');
    const key = randomBytes(16).toString('base64');
    const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    this.req = request({
      host: url.hostname.replace(/^\[|\]$/g, ''), port: url.port, path: url.pathname + url.search,
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': key },
    });
    this.req.once('upgrade', (res, socket, head) => {
      this.socket = socket;
      if (res.statusCode !== 101 || res.headers['sec-websocket-accept'] !== accept || this.readyState === 3) return this.close();
      this.readyState = 1;
      socket.on('data', (chunk) => this.consume(chunk));
      socket.once('error', () => this.fail());
      socket.once('close', () => this.close());
      this.dispatchEvent(new Event('open'));
      if (head.length) this.consume(head);
    });
    this.req.once('response', (res) => { res.resume(); this.fail(); });
    this.req.once('error', () => this.fail());
    this.req.end();
  }

  consume(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 2) {
      const bytes = this.buffer;
      const op = bytes[0] & 15, final = Boolean(bytes[0] & 128);
      if (bytes[0] & 0x70 || bytes[1] & 128) return this.fail();
      let len = bytes[1] & 127, offset = 2;
      if (len === 126) {
        if (bytes.length < 4) return;
        len = bytes.readUInt16BE(2); offset = 4;
      } else if (len === 127) {
        if (bytes.length < 10) return;
        len = Number(bytes.readBigUInt64BE(2)); offset = 10;
      }
      if (len + this.length > 64 * 1024 * 1024 || (op >= 8 && (!final || len > 125))) return this.fail();
      if (bytes.length < offset + len) return;
      const payload = bytes.subarray(offset, offset + len);
      this.buffer = bytes.subarray(offset + len);
      if (op === 8) return this.close();
      if (op === 9) { this.frame(10, payload); continue; }
      if (op === 10) continue;
      if (op !== (this.parts.length ? 0 : 1)) return this.fail();
      this.parts.push(payload);
      this.length += payload.length;
      if (final) {
        const data = Buffer.concat(this.parts, this.length).toString('utf8');
        this.parts = []; this.length = 0;
        this.dispatchEvent(Object.assign(new Event('message'), { data }));
      }
    }
  }

  frame(op, data) {
    const size = data.length, prefix = size < 126 ? 2 : size <= 65535 ? 4 : 10;
    const out = Buffer.allocUnsafe(prefix + 4 + size), mask = randomBytes(4);
    out[0] = 128 | op;
    out[1] = 128 | (prefix === 2 ? size : prefix === 4 ? 126 : 127);
    if (prefix === 4) out.writeUInt16BE(size, 2);
    if (prefix === 10) out.writeBigUInt64BE(BigInt(size), 2);
    mask.copy(out, prefix);
    for (let i = 0; i < size; i++) out[prefix + 4 + i] = data[i] ^ mask[i % 4];
    this.socket.write(out);
  }

  send(message) {
    if (this.readyState !== 1) throw new Error('CDP socket closed');
    this.frame(1, Buffer.from(message, 'utf8'));
  }

  fail() {
    if (this.readyState === 3) return;
    this.dispatchEvent(new Event('error'));
    this.close();
  }

  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.req.destroy();
    this.socket?.destroy();
    this.dispatchEvent(new Event('close'));
  }
}

export const CdpWebSocket = globalThis.WebSocket || LoopbackSocket;
