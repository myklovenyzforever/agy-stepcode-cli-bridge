import { createHash, randomBytes } from 'node:crypto';
import { request } from 'node:http';

const EMPTY = Buffer.alloc(0);
const MAX_MESSAGE = 64 * 1024 * 1024;

// Early Node 20 releases do not expose the built-in WebSocket. CDP needs only
// text messages over a loopback HTTP upgrade, plus fragmentation, ping and close.
export class LoopbackSocket extends EventTarget {
  static OPEN = 1;

  constructor(address) {
    super();
    this.readyState = 0;
    this.chunks = [];
    this.firstChunk = 0;
    this.totalLength = 0;
    this.incoming = null;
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
      if (this.readyState === 3) return socket.destroy();
      if (res.statusCode !== 101 || res.headers['sec-websocket-accept'] !== accept) return this.fail();
      this.readyState = 1;
      socket.on('data', (chunk) => this.consume(chunk));
      socket.once('error', () => this.fail());
      socket.once('close', () => this.finishClose());
      this.dispatchEvent(new Event('open'));
      if (head.length) this.consume(head);
    });
    this.req.once('response', (res) => { res.resume(); this.fail(); });
    this.req.once('error', () => this.fail());
    this.req.end();
  }

  // Consume a complete field. A contiguous field is a view, a split one is
  // copied once. References to consumed chunks are released immediately.
  take(size) {
    if (!size) return EMPTY;
    const first = this.chunks[this.firstChunk];
    const out = size <= first.length ? first.subarray(0, size) : Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
      const chunk = this.chunks[this.firstChunk];
      const n = Math.min(chunk.length, size - offset);
      if (size > first.length) chunk.copy(out, offset, 0, n);
      if (n === chunk.length) this.chunks[this.firstChunk++] = null;
      else this.chunks[this.firstChunk] = chunk.subarray(n);
      offset += n;
    }
    this.totalLength -= size;
    if (this.firstChunk === this.chunks.length || (this.firstChunk >= 128 && this.firstChunk >= this.chunks.length / 2)) {
      this.chunks = this.chunks.slice(this.firstChunk);
      this.firstChunk = 0;
    }
    return out;
  }

  consume(chunk) {
    if (!chunk.length || this.readyState !== 1) return;
    this.chunks.push(chunk);
    this.totalLength += chunk.length;
    while (this.readyState === 1) {
      if (!this.incoming) {
        if (this.totalLength < 2) return;
        const [flags, size] = this.take(2);
        const op = flags & 15, final = Boolean(flags & 128), len = size & 127;
        if (flags & 0x70 || ![0, 1, 8, 9, 10].includes(op)) return this.fail();
        if (op >= 8 ? !final || len > 125 : op !== (this.parts.length ? 0 : 1)) return this.fail();
        this.incoming = { op, final, len, masked: Boolean(size & 128), headerReady: false };
      }
      const frame = this.incoming;
      if (!frame.headerReady) {
        const extra = frame.len === 126 ? 2 : frame.len === 127 ? 8 : 0;
        if (this.totalLength < extra + (frame.masked ? 4 : 0)) return;
        if (extra === 2) frame.len = this.take(2).readUInt16BE();
        if (extra === 8) frame.len = Number(this.take(8).readBigUInt64BE());
        if (frame.op < 8 && frame.len + this.length > MAX_MESSAGE) return this.fail();
        if (frame.masked) frame.mask = this.take(4);
        frame.headerReady = true;
      }
      const { op, final, len, mask } = frame;
      if (this.totalLength < len) return;
      const payload = this.take(len);
      this.incoming = null;
      if (mask) for (let i = 0; i < len; i++) payload[i] ^= mask[i % 4];
      if (op === 8) {
        if (len === 1) return this.fail();
        return this.close(payload);
      }
      if (op === 9) { this.frame(10, payload); continue; }
      if (op === 10) continue;
      this.parts.push(payload);
      this.length += payload.length;
      if (final) {
        const data = (this.parts.length === 1 ? payload : Buffer.concat(this.parts, this.length)).toString('utf8');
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
    this.finishClose();
  }

  close(payload = EMPTY) {
    if (this.readyState !== 1) return this.finishClose();
    this.frame(8, payload);
    this.finishClose(true);
  }

  finishClose(flush = false) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.parts = [];
    this.chunks = [];
    this.incoming = null;
    this.firstChunk = this.totalLength = this.length = 0;
    if (flush) this.socket.end(() => this.socket.destroy());
    else { this.req.destroy(); this.socket?.destroy(); }
    this.dispatchEvent(new Event('close'));
  }
}

export const CdpWebSocket = globalThis.WebSocket || LoopbackSocket;
