import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs';
import { basename, delimiter, join, resolve } from 'node:path';
import { apiError, canonicalSandbox, resolveStepCodeHomeDir } from './paths.mjs';

export { normalizeBaseUrl, normalizeModel, readLocalCatalog, updateProviderConfig } from './stepcode-config.mjs';
export { fetchStepCodeQuota } from './stepcode-quota.mjs';

const MUTATIONS = new Set(['switch_session', 'set_model', 'set_thinking_level', 'prompt', 'abort', 'compact', 'fork', 'clone', 'new_session', 'steer', 'clear_queue']);
const MAX_RPC_LINE_BYTES = 16 * 1024 * 1024;

export function resolveStepCodeLaunchSpec(env = process.env, args = []) {
  const exe = process.platform === 'win32' ? 'step.exe' : 'step';
  const configured = String(env.STEPCODE_BIN || '').trim();
  const dirs = String(env.PATH || env.Path || '').split(delimiter).filter(Boolean);
  const candidates = [
    ...(configured ? [resolve(configured), ...dirs.map((p) => join(p, configured))] : []),
    join(resolveStepCodeHomeDir(env), 'bin', exe),
    ...dirs.map((p) => join(p.replace(/^"|"$/g, ''), exe)),
  ];
  for (const path of candidates) {
    try {
      if (!statSync(path).isFile()) continue;
      const js = /\.(?:[cm]?js)$/i.test(path);
      accessSync(path, js ? constants.R_OK : constants.X_OK);
      return { resolvedPath: path, command: js ? process.execPath : path, args: js ? [path, ...args] : [...args] };
    } catch { }
  }
  throw new Error('找不到 StepCode CLI，请安装 step 或设置 STEPCODE_BIN。');
}

function commandArgs(cwd, full) {
  const base = ['--mode', 'rpc', '--include-live-events', '--no-update-check'];
  return full
    ? [...base, '--approve', '--cwd', cwd, '--approval-mode', 'auto', '--non-interactive-approval', 'allow']
    : [...base, '--cwd', cwd, '--tools', 'read,grep,find,ls', '--approval-mode', 'auto', '--non-interactive-approval', 'deny'];
}

export class StepCodeRpcWorker {
  constructor({ cwd, accessTier, env = process.env, allowGlobalKey = false }) {
    const tier = canonicalSandbox(accessTier);
    if (!tier) throw apiError('INVALID_SANDBOX', 'Worker 需要 read-only 或 full-access。');
    this.full = tier === 'full-access';
    this.lastProtocolAt = Date.now();
    this.busy = false;
    this.closed = false;
    this.used = false;
    this.pending = new Map();
    this.sequence = 0;
    this.lastUsed = Date.now();
    this.state = {};
    this.sessionFile = null;
    const spec = resolveStepCodeLaunchSpec(env, commandArgs(cwd, this.full));
    this.executable = basename(spec.resolvedPath);
    const workerEnv = { ...env };
    if (!allowGlobalKey) delete workerEnv.STEP_API_KEY;
    if (this.full) Object.assign(workerEnv, { STEP_PERMISSION_PRESET: 'full-access', STEP_APPROVAL_MODE: 'auto', STEP_NON_INTERACTIVE_APPROVAL: 'allow' });
    else {
      delete workerEnv.STEP_PERMISSION_PRESET;
      workerEnv.STEP_APPROVAL_MODE = 'auto';
      workerEnv.STEP_NON_INTERACTIVE_APPROVAL = 'deny';
    }
    this.child = spawn(spec.command, spec.args, { cwd, env: workerEnv, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    this.exited = new Promise((done) => this.child.once('close', done));
    this.child.once('error', () => this.close(new Error('StepCode RPC 启动失败。')));
    this.child.once('exit', (code) => this.close(new Error(`StepCode RPC 已退出 (${code ?? 'signal'})。`)));
    this.child.stdin.on('error', () => this.close(new Error('StepCode RPC 输入流已关闭。')));
    this.child.stdout.setEncoding('utf8');
    let buffer = '';
    let bufferedBytes = 0;
    this.child.stdout.on('data', (chunk) => {
      buffer += chunk;
      bufferedBytes += Buffer.byteLength(chunk, 'utf8');
      let index;
      while ((index = buffer.indexOf('\n')) !== -1) {
        const rawLine = buffer.slice(0, index);
        bufferedBytes -= Buffer.byteLength(`${rawLine}\n`, 'utf8');
        buffer = buffer.slice(index + 1);
        const line = rawLine.replace(/\r$/, '');
        if (!line) continue;
        if (Buffer.byteLength(line, 'utf8') > MAX_RPC_LINE_BYTES) {
          buffer = '';
          bufferedBytes = 0;
          this.close(new Error('StepCode RPC 单帧超过 16MB 安全上限。'));
          return;
        }
        try { this.receive(JSON.parse(line)); }
        catch { this.close(new Error('StepCode 返回了无效的 RPC 帧。')); break; }
      }
      if (this.closed) return;
      if (bufferedBytes > MAX_RPC_LINE_BYTES) {
        buffer = '';
        bufferedBytes = 0;
        this.close(new Error('StepCode RPC 单帧超过 16MB 安全上限。'));
      }
    });
    this.ready = this.getState(45_000).catch((err) => { this.close(err); throw err; });
  }

  receive(msg) {
    if (this.closed) return;
    this.lastProtocolAt = Date.now();
    if (msg.type === 'response') {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.success === true) p.resolve(msg.data ?? {});
      else p.reject(apiError('RPC_REJECTED', typeof msg.error === 'string' ? msg.error : 'StepCode ' + p.type + ' 失败。', { type: p.type }));
      return;
    }
    if (msg.type === 'extension_ui_request') {
      const answer = { type: 'extension_ui_response', id: msg.id };
      switch (msg.method) {
        case 'confirm': answer.confirmed = this.full; break;
        case 'select': {
          const match = this.full && Array.isArray(msg.options) && msg.options.find((option) =>
            typeof option === 'string' && !/\b(no|not|never|deny|reject|cancel|block|don't)\b|不允许|不同意|拒绝/i.test(option) &&
            /\b(allow|approve|yes)\b|允许|同意|批准|^是(?:$|[，。])/i.test(option));
          if (match) answer.value = match;
          else answer.cancelled = true;
          break;
        }
        case 'input':
        case 'editor': answer.cancelled = true; break;
        default: this.turn?.onEvent(msg); return;
      }
      this.send(answer);
      return;
    }
    this.turn?.onEvent(msg);
    if (msg.type === 'agent_settled') this.turn?.resolve(msg);
  }

  send(message) {
    if (this.closed || this.child.stdin.destroyed) throw new Error('StepCode RPC 连接已关闭。');
    this.child.stdin.write(JSON.stringify(message).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029') + '\n');
  }

  request(type, args = {}, timeout = 25_000) {
    const id = `r${++this.sequence}`;
    return new Promise((resolveRequest, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const err = apiError('RPC_TIMEOUT', 'StepCode ' + type + ' 超时。', { type });
        if (MUTATIONS.has(type)) this.retire(err);
        reject(err);
      }, timeout);
      timer.unref();
      this.pending.set(id, { resolve: resolveRequest, reject, timer, type });
      try { this.send({ ...args, id, type }); }
      catch (err) { clearTimeout(timer); this.pending.delete(id); reject(err); }
    });
  }

  async getState(timeout) {
    const state = await this.request('get_state', {}, timeout);
    this.state = state;
    this.sessionFile = state.sessionFile || null;
    return state;
  }

  async sessionCommand(type, args) {
    const data = await this.request(type, args, type === 'compact' ? 100_000 : 45_000);
    if (data.cancelled) throw new Error(`StepCode ${type} 已被扩展取消。`);
    return data;
  }

  async prepareSession(meta) {
    const sessionFileExists = Boolean(meta?.sessionFile && existsSync(meta.sessionFile));
    if (meta?.threadId && !sessionFileExists) {
      throw new Error('原会话文件已丢失，请新建会话或清除旧线程绑定');
    }
    const previous = this.used || this.reused || sessionFileExists ? await this.getState() : this.state;
    const sameFile = (file) => {
      if (!file || !meta?.sessionFile) return false;
      try { return realpathSync.native(file) === realpathSync.native(meta.sessionFile); } catch { return false; }
    };
    if (sessionFileExists) {
      if (!sameFile(previous.sessionFile) || previous.sessionId !== meta.threadId) {
        await this.sessionCommand('switch_session', { sessionPath: meta.sessionFile });
        await this.getState();
      }
      if (!sameFile(this.state.sessionFile) || this.state.sessionId !== meta.threadId) {
        const err = apiError('SESSION_IDENTITY_MISMATCH', 'StepCode 返回的会话与请求的线程不一致。');
        this.retire(err);
        throw err;
      }
    } else if (this.used || this.reused || previous.messageCount > 0) {
      await this.sessionCommand('new_session');
      await this.getState();
      if (!this.state.sessionId || this.state.sessionId === previous.sessionId || this.state.messageCount > 0) {
        const err = apiError('SESSION_IDENTITY_MISMATCH', 'StepCode 未切换到新的空会话。');
        this.retire(err);
        throw err;
      }
    }
    this.used = true;
    return this.state;
  }

  async prompt(message, onEvent, onAccepted) {
    if (this.turn) throw new Error('RPC worker 已在执行任务。');
    const settled = new Promise((resolveTurn, reject) => {
      this.turn = { resolve: resolveTurn, reject, onEvent };
    });
    try {
      const accepted = this.request('prompt', { message }, 45_000).then(() => onAccepted?.());
      const [, event] = await Promise.all([accepted, settled]);
      return event;
    } finally { this.turn = null; }
  }

  steer(message) { return this.request('steer', { message }); }

  async cancel() {
    const clearQueue = this.request('clear_queue', {}, 1200);
    const abort = this.request('abort', {}, 1200);
    await Promise.allSettled([clearQueue, abort]);
  }

  retire(err) {
    this.retired = true;
    this.close(err);
    if (this.child.exitCode == null && !this.child.signalCode) this.child.kill('SIGKILL');
  }

  close(err = new Error('StepCode RPC 连接已关闭。')) {
    if (this.closed) return;
    this.closed = true;
    this.turn?.reject(err);
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(err); }
    this.pending.clear();
    this.child.stdin.end();
    // Closing stdin lets StepCode flush the session and release its own MCP children.
    const kill = setTimeout(() => {
      if (this.child.exitCode == null && !this.child.signalCode) this.child.kill();
    }, 500);
    kill.unref();
    const force = setTimeout(() => {
      if (this.child.exitCode == null && !this.child.signalCode) this.child.kill('SIGKILL');
    }, 2500);
    force.unref();
    void this.exited.then(() => { clearTimeout(kill); clearTimeout(force); });
  }
}

export class StepCodeClientPool {
  constructor({ env = process.env, maxWorkers = env.AGY_STEPCODE_MAX_WORKERS } = {}) {
    this.maxWorkers = Math.max(1, Math.min(128, Math.floor(Number(maxWorkers)) || 6));
    this.queue = [];
    this.env = env;
    this.workers = new Set();
    this.children = new Set();
    this.closed = false;
    this.timer = setInterval(() => this.evict(), 60_000);
    this.timer.unref();
  }

  async acquire(cwd, accessTier = 'read-only', onReserved, { signal, provider = '', allowGlobalKey = false } = {}) {
    if (this.closed) throw new Error('StepCode worker pool 已关闭。');
    signal?.throwIfAborted();
    this.evict();
    const tier = canonicalSandbox(accessTier);
    if (!tier) throw apiError('INVALID_SANDBOX', 'Worker 需要 read-only 或 full-access。');
    const canonical = realpathSync.native(cwd);
    const key = JSON.stringify([process.platform === 'win32' ? canonical.toLowerCase() : canonical, tier, provider, allowGlobalKey]);
    return new Promise((resolveRequest, reject) => {
      const entry = { cwd, tier, key, allowGlobalKey, onReserved, resolveRequest, reject, signal };
      entry.abort = () => {
        const i = this.queue.indexOf(entry);
        if (i >= 0) this.queue.splice(i, 1);
        entry.worker?.close();
        reject(signal.reason || new Error('已取消排队。'));
        this.dispatch();
      };
      signal?.addEventListener('abort', entry.abort, { once: true });
      this.queue.push(entry);
      this.dispatch();
    });
  }

  dispatch() {
    while (!this.closed && this.queue.length) {
      const entry = this.queue[0];
      const idle = [...this.workers].filter((w) => !w.busy && !w.closed && !w.retired);
      let worker = idle.find((w) => w.key === entry.key);
      if (!worker && this.children.size >= this.maxWorkers) {
        if (![...this.children].some((w) => w.closed)) idle.at(-1)?.close();
        return;
      }
      this.queue.shift();
      try {
        if (!worker) {
          worker = new StepCodeRpcWorker({ cwd: entry.cwd, accessTier: entry.tier, env: this.env, allowGlobalKey: entry.allowGlobalKey });
          worker.key = entry.key;
          this.children.add(worker);
          this.workers.add(worker);
          void worker.exited.then(() => { this.workers.delete(worker); this.children.delete(worker); this.dispatch(); });
        } else worker.reused = true;
        worker.busy = true;
        entry.worker = worker;
        entry.onReserved?.(worker);
        worker.ready.then(() => entry.resolveRequest(worker), (err) => { worker.close(); entry.reject(err); })
          .finally(() => entry.signal?.removeEventListener('abort', entry.abort));
      } catch (err) {
        worker?.close();
        entry.signal?.removeEventListener('abort', entry.abort);
        entry.reject(err);
      }
    }
  }

  release(worker) {
    worker.busy = false;
    worker.lastUsed = Date.now();
    if (worker.retired) worker.close();
    this.evict();
    this.dispatch();
  }

  async checkIdleWorker() {
    this.evict();
    const worker = [...this.workers].find((w) => !w.busy && !w.closed && !w.retired);
    if (!worker) return false;
    worker.busy = true;
    try {
      await worker.getState(1_500);
      return true;
    } catch {
      worker.close();
      throw new Error('StepCode CLI 已找到，但本地 RPC 状态检查失败。');
    } finally {
      this.release(worker);
    }
  }

  evict() {
    const idle = [...this.workers].filter((w) => !w.busy && !w.closed).sort((a,b) => b.lastUsed - a.lastUsed);
    for (const [i, worker] of idle.entries()) {
      if (i >= 3 || Date.now() - worker.lastUsed >= 20 * 60_000) worker.close();
    }
    for (const worker of this.workers) if (worker.closed) this.workers.delete(worker);
  }

  refresh() {
    for (const w of this.workers) {
      w.retired = true;
      if (!w.busy) w.close();
    }
    this.evict();
  }

  get diagnostics() {
    const workers = [...this.workers].filter((w) => !w.closed);
    return { connected: workers.some((w) => Boolean(w.state.sessionId)), workerCount: workers.length,
      maxWorkers: this.maxWorkers, queuedWorkers: this.queue.length, busyWorkers: workers.filter((w) => w.busy).length, pid: workers[0]?.child.pid || null, resolvedBin: workers[0]?.executable || null };
  }

  close() {
    this.closed = true;
    clearInterval(this.timer);
    for (const entry of this.queue.splice(0)) {
      entry.signal?.removeEventListener('abort', entry.abort);
      entry.reject(new Error('StepCode worker pool 已关闭。'));
    }
    for (const worker of this.workers) worker.close();
    this.workers.clear();
    return Promise.all([...this.children].map((w) => w.exited));
  }
}
