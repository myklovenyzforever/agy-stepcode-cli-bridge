import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { buildFileRefContext } from './file-tools.mjs';

const exec = promisify(execFile);
const waitMs = (sec, fallback) => 1000 * Math.max(0, Math.min(120, Number.isFinite(Number(sec ?? NaN)) ? Number(sec) : fallback));
const SPEED_WINDOW_MS = 4000;
const SPEED_IDLE_MS = 3000;
const SPEED_MIN_WINDOW_MS = 500;
const SPEED_PEAK_MIN_WINDOW_MS = 400;
const SPEED_PEAK_MIN_TOKENS = 5;
const roundSpeed = (value) => Math.round((Number(value) || 0) * 10) / 10;

export function estimateOutputTokens(text) {
  let tokens = 0;
  for (const char of String(text || '')) {
    const cp = char.codePointAt(0);
    const cjk = (cp >= 0x2e80 && cp <= 0x9fff) || (cp >= 0xac00 && cp <= 0xd7af)
      || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0x20000 && cp <= 0x3134f);
    if (cjk) tokens += 1;
    else if (/\s/u.test(char)) tokens += 0.1;
    else if (cp <= 0x7f) tokens += 0.25;
    else tokens += 0.5;
  }
  return tokens;
}

export class OutputSpeedTracker {
  constructor() {
    this.samples = [];
    this.lastDeltaAt = null;
    this.generationStartedAt = null;
    this.genDurationMs = 0;
    this.estimatedOutputTokens = 0;
    this.measuredOutputTokens = 0;
    this.peakTokPerSec = 0;
  }

  startMessage(now = Date.now()) {
    if (this.generationStartedAt == null) this.generationStartedAt = now;
  }

  addDelta(delta, now = Date.now()) {
    const tokens = estimateOutputTokens(delta);
    if (!tokens) return this.speed(now);
    this.startMessage(now);
    if (this.lastDeltaAt == null || now - this.lastDeltaAt > SPEED_IDLE_MS) this.samples = [];
    this.lastDeltaAt = now;
    this.estimatedOutputTokens += tokens;
    this.samples.push({ at: now, tokens });
    const { spanMs, tokens: windowTokens } = this._windowStats(now);
    if (spanMs >= SPEED_PEAK_MIN_WINDOW_MS && windowTokens >= SPEED_PEAK_MIN_TOKENS) {
      this.peakTokPerSec = Math.max(this.peakTokPerSec, this._windowSpeed(now));
    }
    return this.speed(now);
  }

  endMessage(usage, now = Date.now()) {
    if (this.generationStartedAt != null) {
      this.genDurationMs += Math.max(0, now - this.generationStartedAt);
      this.generationStartedAt = null;
    }
    const output = Number(usage?.output ?? usage?.outputTokens);
    if (Number.isFinite(output) && output > 0) this.measuredOutputTokens += output;
    return this.speed(now);
  }

  finish({ outputTokens = 0, durationMs = 0, now = Date.now() } = {}) {
    if (this.generationStartedAt != null) {
      this.genDurationMs += Math.max(0, now - this.generationStartedAt);
      this.generationStartedAt = null;
    }
    const tokens = this.measuredOutputTokens || Number(outputTokens) || this.estimatedOutputTokens;
    const duration = this.genDurationMs || Number(durationMs);
    const avg = tokens > 0 && duration > 0 ? tokens / (duration / 1000) : 0;
    return { liveTokPerSec: 0, avgTokPerSec: roundSpeed(avg), peakTokPerSec: roundSpeed(this.peakTokPerSec) };
  }

  speed(now = Date.now()) {
    const idle = this.lastDeltaAt == null || now - this.lastDeltaAt > SPEED_IDLE_MS;
    const tokens = this.measuredOutputTokens;
    const avg = tokens > 0 && this.genDurationMs > 0 ? tokens / (this.genDurationMs / 1000) : 0;
    return {
      liveTokPerSec: roundSpeed(idle ? 0 : this._windowSpeed(now)),
      avgTokPerSec: roundSpeed(avg),
      peakTokPerSec: roundSpeed(this.peakTokPerSec),
    };
  }

  _windowStats(now) {
    while (this.samples.length && now - this.samples[0].at > SPEED_WINDOW_MS) this.samples.shift();
    return {
      spanMs: this.samples.length ? Math.max(0, now - this.samples[0].at) : 0,
      tokens: this.samples.reduce((sum, sample) => sum + sample.tokens, 0),
    };
  }

  _windowSpeed(now) {
    const { spanMs, tokens } = this._windowStats(now);
    if (!tokens) return 0;
    return tokens / (Math.max(spanMs, SPEED_MIN_WINDOW_MS) / 1000);
  }
}

async function gitSnapshot(cwd) {
  const git = async (...args) => (await exec('git', ['-c', 'core.quotepath=false', ...args], {
    cwd, windowsHide: true, timeout: 5000, maxBuffer: 8 * 1024 * 1024,
  })).stdout;
  try {
    const opts = ['--no-ext-diff', '--no-textconv', '--no-renames', '--no-color'];
    const [status, diff] = await Promise.all([
      git('status', '--porcelain=v1', '--no-renames', '-z', '--', '.'),
      git('diff', ...opts, 'HEAD', '--', '.').catch(() => git('diff', ...opts, '--', '.')),
    ]);
    const patches = new Map();
    for (const patch of diff.split(/^(?=diff --git )/m).filter(Boolean)) {
      patches.set(patch.slice(0, patch.indexOf('\n')), patch);
    }
    return { status: new Set(status.split('\0').filter(Boolean)), patches };
  } catch { return null; }
}

async function gitChanges(before, cwd) {
  if (!before) return {};
  const after = await gitSnapshot(cwd);
  if (!after) return {};
  const patches = [...after.patches].filter(([name, body]) => before.patches.get(name) !== body);
  const changedFiles = [...after.status].filter((row) => !before.status.has(row) ||
    patches.some(([name]) => name.endsWith('b/' + row.slice(3)))).map((row) => ({ path: row.slice(3), status: row.slice(0, 2).trim() }));
  const diffText = patches.map(([, patch]) => patch).join('');
  const added = (diffText.match(/^\+(?!\+)/gm) || []).length;
  const removed = (diffText.match(/^-(?!-)/gm) || []).length;
  return { changedFiles, diffText, diffStat: changedFiles.length || diffText ? `${changedFiles.length} files · +${added} / −${removed}` : '' };
}

const blockText = (blocks, type) => (Array.isArray(blocks) ? blocks : [])
  .filter((b) => b?.type === type).map((b) => String(b[type] || '')).join('\n');

export function normalizeTokenUsage(raw = {}) {
  const inputTokens = Math.max(0, Number(raw.input ?? raw.inputTokens) || 0);
  const outputTokens = Math.max(0, Number(raw.output ?? raw.outputTokens) || 0);
  const cachedInputTokens = Math.max(0, Number(raw.cacheRead ?? raw.cachedInputTokens) || 0);
  const cacheWriteTokens = Math.max(0, Number(raw.cacheWrite ?? raw.cacheWriteTokens) || 0);
  const summedTotal = inputTokens + cachedInputTokens + cacheWriteTokens + outputTokens;
  const providedTotal = Number(raw.total ?? raw.totalTokens);
  const totalTokens = Number.isFinite(providedTotal) && providedTotal > 0 ? providedTotal : summedTotal;
  const inputIncludesCache = cachedInputTokens > 0 && inputTokens >= cachedInputTokens && totalTokens > 0
    && Math.abs(inputTokens + outputTokens - totalTokens)
      < Math.abs(inputTokens + cachedInputTokens + cacheWriteTokens + outputTokens - totalTokens);
  const totalInputTokens = inputIncludesCache ? inputTokens : inputTokens + cachedInputTokens + cacheWriteTokens;
  const cacheHitPercent = totalInputTokens > 0
    ? Math.min(100, Math.max(0, cachedInputTokens / totalInputTokens * 100))
    : 0;
  return { inputTokens, outputTokens, cachedInputTokens, cacheWriteTokens, totalTokens, totalInputTokens, cacheHitPercent };
}

function usageFrom(stats, last) {
  if (!stats.tokens && !last) return null;
  const t = stats.tokens || last || {};
  return {
    ...normalizeTokenUsage(t),
    cost: stats.cost ?? last?.cost?.total ?? null, contextUsage: stats.contextUsage || null,
  };
}

export class JobRunner {
  constructor(hub) {
    this.hub = hub;
    this.store = hub.store;
    this.jobs = new Map();
    this.locks = new Set();
  }

  thread(id, key, conversationId) {
    const threads = this.store.getThreads();
    if (id) return Object.hasOwn(threads, id) ? threads[id] : null;
    return key ? Object.values(threads).find((t) => t.sessionKey === key && t.conversationId === conversationId) : null;
  }

  reserve(keys) {
    if (keys.some((key) => this.locks.has(key))) throw new Error('此 StepCode 会话已有操作正在执行，请先等待完成。');
    for (const key of keys) this.locks.add(key);
  }

  async start(params = {}) {
    const { prompt, sessionKey = null, threadId = null } = params;
    const access = this.hub.requireAccess(params);
    if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('prompt is required');
    const convId = access.conversationId;
    const meta = this.thread(threadId, sessionKey, convId);
    if (threadId && !meta) throw new Error('找不到指定的 StepCode 会话。');
    if (meta?.conversationId && convId !== meta.conversationId) throw new Error('StepCode 会话属于其他对话。');
    const cwd = resolve(params.cwd || meta?.cwd || this.store.getConversationState(convId)?.workspacePath || process.cwd());
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw new Error('工作目录不存在。');
    const resolved = this.hub.resolveEffectiveParams({ ...params, conversationId: convId });
    const mode = params.mode || 'code';
    if (!['ask','review','code'].includes(mode)) throw new Error('不支持的任务模式。');
    const sandbox = mode === 'code' ? resolved.sandbox : 'read-only';
    const files = (params.files || []).map((f) => {
      const item = typeof f === 'string' ? { path: f } : f;
      return { ...item, path: this.hub.publicFile(resolve(cwd, item.path)) };
    });
    const { contextBlock, inspectedFiles } = buildFileRefContext(files);
    const roots = (params.readableRoots || []).map((root) => resolve(cwd, root));
    const fullPrompt = this.hub.privacy.text(prompt.trim() + contextBlock + (roots.length ? `\n\nAdditional readable directories:\n${roots.join('\n')}` : ''));
    const keys = [meta && `id:${meta.threadId}`, sessionKey && JSON.stringify([convId,sessionKey])].filter(Boolean);
    this.reserve(keys);
    const jobId = `job_${randomUUID()}`;
    const rt = { jobId, keys, cwd, convId, sessionKey, mode, sandbox, resolved, meta, worker: null, submitted: false, cancelled: false, queuedSteers: [], speedTracker: new OutputSpeedTracker() };
    try {
      this.store.createJob({ jobId, mode, sandbox, cwd, model: resolved.model, reasoningEffort: resolved.reasoningEffort,
        prompt: fullPrompt, conversationId: convId, conversationTitle: this.store.getConversationState(convId)?.title, sessionKey,
        threadId: meta?.threadId, files: inspectedFiles, readableRoots: roots });
    } catch (err) { for (const key of keys) this.locks.delete(key); throw err; }
    this.jobs.set(jobId, rt);
    rt.done = this.execute(rt, fullPrompt).finally(() => {
      for (const key of rt.keys) this.locks.delete(key);
      this.jobs.delete(jobId);
    });
    return this.waitResult(jobId, params.waitSec ?? this.store.getSettings().defaultWaitSec);
  }

  recordSession(rt, state) {
    const threadId = state.sessionId || rt.threadId;
    if (!threadId) return;
    rt.threadId = threadId;
    const lock = `id:${threadId}`;
    if (!rt.keys.includes(lock)) { this.reserve([lock]); rt.keys.push(lock); }
    if (rt.meta?.sessionKey && rt.meta.threadId !== threadId) this.store.saveThreadMeta(rt.meta.threadId, { sessionKey: null });
    this.store.saveThreadMeta(threadId, {
      cwd: rt.cwd, sessionFile: state.sessionFile || rt.worker.sessionFile, conversationId: rt.convId,
      sessionKey: rt.sessionKey || rt.meta?.sessionKey || null,
    });
    this.store.updateActiveJob(rt.jobId, { threadId });
    if (rt.convId) this.store.updateConversationState(rt.convId, { lastThreadId: threadId });
  }

  async execute(rt, prompt) {
    const { jobId, resolved, cwd } = rt;
    const turn = { index: 0, finalText: '', live: '', thinking: '', last: null };
    let status = 'completed', error = null, tokenUsage = null, diffs = {}, timer;
    try {
      const before = rt.sandbox === 'read-only' ? null : await gitSnapshot(cwd);
      if (rt.cancelled) throw new Error('已取消');
      const tier = rt.sandbox === 'read-only' ? 'read-only' : 'full';
      const w = await this.hub.pool.acquire(cwd, tier, (reserved) => { rt.worker = reserved; });
      if (rt.cancelled) throw new Error('已取消');
      this.recordSession(rt, await w.prepareSession(rt.meta));
      await w.request('set_model', { provider: resolved.provider, modelId: resolved.modelId });
      await w.request('set_thinking_level', { level: resolved.reasoningEffort });
      this.hub.requireAccess({ conversationId: rt.convId });
      if (rt.cancelled) throw new Error('已取消');
      const settings = this.store.getSettings();
      this.store.updateActiveJob(jobId, { phase: 'streaming' });
      if (settings.idleTimeoutSec || settings.maxRuntimeSec) {
        timer = setInterval(() => {
          const job = this.store.getActiveJob(jobId);
          if (!job || rt.cancelled) return;
          if ((settings.idleTimeoutSec && Date.now() - job.lastActivityMono > settings.idleTimeoutSec * 1000) ||
              (settings.maxRuntimeSec && Date.now() - job.startedMono > settings.maxRuntimeSec * 1000)) void this.cancel(rt).catch(() => {});
        }, 1000);
        timer.unref();
      }
      rt.submitted = true;
      const outcome = await w.prompt(prompt, (event) => this.event(rt, turn, event), async () => {
        rt.accepted = true;
        for (const text of rt.queuedSteers.splice(0)) {
          if (rt.cancelled || rt.settled) {
            this.store.appendStep(jobId, 'steer', '任务已结束，未送达追加指令', text);
          } else {
            try {
              await w.steer(text);
              this.store.appendStep(jobId, 'steer', '已送达追加指令', text);
            } catch (err) { this.store.appendStep(jobId, 'steer', '追加指令发送失败', err.message); }
          }
        }
      });
      rt.submitted = false;
      const [textResult, statsResult] = await Promise.allSettled([w.request('get_last_assistant_text'), w.request('get_session_stats')]);
      if (!turn.finalText && !turn.live) turn.finalText = textResult.value?.text || '';
      const stats = statsResult.value || {};
      if (statsResult.status === 'rejected') this.store.appendStep(jobId, 'system', '会话统计暂不可用', statsResult.reason.message);
      if (stats.sessionFile) w.sessionFile = stats.sessionFile;
      this.recordSession(rt, stats);
      tokenUsage = usageFrom(stats, turn.last?.usage);
      if (outcome.failure || turn.last?.stopReason === 'error') {
        status = 'failed';
        error = outcome.failure?.message || turn.last?.errorMessage || 'StepCode 未能完成任务。';
      }
      if (turn.last?.stopReason === 'aborted') rt.cancelled = true;
      diffs = await gitChanges(before, cwd);
    } catch (err) {
      status = 'failed';
      error = err.message;
      rt.worker?.close();
    } finally {
      clearInterval(timer);
      if (rt.worker) this.hub.pool.release(rt.worker);
      const active = this.store.getActiveJob(jobId);
      const speed = rt.speedTracker.finish({ outputTokens: tokenUsage?.outputTokens, durationMs: active?.durationMs || 0 });
      this.store.finishJob(jobId, {
        status: rt.cancelled ? 'cancelled' : status, error: rt.cancelled ? null : error,
        responseText: turn.finalText || turn.live, tokenUsage, threadId: rt.threadId, ...diffs,
        speed, genDurationMs: Math.round(rt.speedTracker.genDurationMs),
      });
    }
  }

  recordSpeed(rt, delta) {
    const speed = rt.speedTracker.addDelta(delta);
    this.store.updateActiveJob(rt.jobId, {
      speed,
      genDurationMs: Math.round(rt.speedTracker.genDurationMs),
      lastStreamMono: rt.speedTracker.lastDeltaAt,
    });
  }

  event(rt, turn, msg) {
    const id = rt.jobId;
    if (msg.type === 'agent_settled') rt.settled = true;
    this.store.touchActiveJob(id);
    if (msg.type === 'message_start' && msg.message?.role === 'assistant') {
      turn.index++;
      turn.live = ''; turn.thinking = ''; turn.finalText = '';
      rt.speedTracker.startMessage();
      this.store.updateActiveJob(id, { liveText: '', reasoningBuffer: '' });
    }
    if (msg.type === 'message_update') {
      const ev = msg.assistantMessageEvent || {};
      if (ev.type === 'text_delta') { turn.live += ev.delta || ''; this.store.appendLiveDelta(id, 'liveText', ev.delta); }
      if (ev.type === 'thinking_delta') {
        turn.thinking += ev.delta || '';
        this.store.appendLiveDelta(id, 'reasoningBuffer', ev.delta);
        this.store.upsertStep(id, `thinking_${turn.index}`, { kind: 'reasoning', status: 'running', label: '思考中', detail: turn.thinking.slice(-1200) });
      }
      if (['text_delta', 'thinking_delta', 'toolcall_delta'].includes(ev.type)) {
        const delta = typeof ev.delta === 'string' ? ev.delta : ev.delta == null ? '' : JSON.stringify(ev.delta);
        if (delta) this.recordSpeed(rt, delta);
      }
      if (ev.type === 'toolcall_start') this.store.upsertStep(id, ev.id, { kind: 'tool', status: 'running', label: ev.toolName || 'tool' });
    }
    if (/^tool_execution_(start|update|end)$/.test(msg.type)) {
      const name = msg.toolName || 'tool';
      const content = msg.result?.content || msg.partialResult?.content;
      const command = msg.args?.command || msg.args?.path || msg.args?.pattern || '';
      this.store.upsertStep(id, msg.toolCallId, {
        kind: ['bash','powershell'].includes(name) ? 'command' : 'tool', label: name, command,
        status: msg.type.endsWith('_end') ? (msg.isError ? 'failed' : 'done') : 'running',
        detail: blockText(content, 'text') || (msg.args ? JSON.stringify(msg.args) : ''),
      });
    }
    if (msg.type === 'message_end' && msg.message?.role === 'assistant') {
      turn.last = msg.message;
      turn.finalText = blockText(msg.message.content, 'text');
      const thinking = blockText(msg.message.content, 'thinking');
      const speed = rt.speedTracker.endMessage(msg.message.usage);
      this.store.updateActiveJob(id, {
        liveText: turn.finalText || turn.live, reasoningBuffer: thinking || turn.thinking,
        speed, genDurationMs: Math.round(rt.speedTracker.genDurationMs),
      });
      if (thinking || turn.thinking) this.store.upsertStep(id, `thinking_${turn.index}`, { kind: 'reasoning', label: '思考', detail: thinking || turn.thinking });
    }
    if (msg.type === 'extension_ui_request' && (msg.method === 'notify' || msg.method === 'setStatus')) {
      this.store.appendStep(id, 'system', msg.message || msg.statusText || msg.method);
    }
    if (['agent_start','agent_end','auto_retry_start','compaction_start'].includes(msg.type)) this.store.appendStep(id, 'system', msg.type);
  }

  async cancel(rt) {
    if (rt.cancelled || rt.settled) return;
    rt.cancelled = true;
    if (!rt.submitted) { rt.worker?.close(); return; }
    try { await rt.worker.cancel(); }
    catch (err) { rt.worker.close(err); }
    if (!rt.settled) {
      const timer = setTimeout(() => { if (!rt.settled) rt.worker.close(new Error('终止任务超时。')); }, 5_000);
      timer.unref();
    }
  }

  async wait(jobId, { waitSec = 90, steer, cancel, conversationId } = {}) {
    const job = this.store.getJob(jobId);
    if (!job) throw new Error('找不到任务。');
    const caller = this.hub.requireAccess({ conversationId: conversationId || this.hub.activeId || job.conversationId });
    if (caller.conversationId !== job.conversationId) throw new Error('任务属于其他对话。');
    const rt = this.jobs.get(jobId);
    if (rt && cancel) await this.cancel(rt);
    else if (rt && steer?.trim()) {
      const text = this.hub.privacy.text(steer.trim());
      if (rt.cancelled || rt.settled) throw new Error('当前任务已结束，无法追加指令。');
      if (rt.accepted) {
        await rt.worker.steer(text);
        this.store.appendStep(jobId, 'steer', '已送达追加指令', text);
      } else {
        rt.queuedSteers.push(text);
        this.store.appendStep(jobId, 'steer', '等待任务受理后发送', text);
      }
    }
    return this.waitResult(jobId, waitSec);
  }

  async waitResult(id, seconds) {
    const rt = this.jobs.get(id);
    const ms = waitMs(seconds, 90);
    if (rt && ms) {
      let timer;
      try { await Promise.race([rt.done, new Promise((done) => { timer = setTimeout(done, ms); timer.unref(); })]); }
      finally { clearTimeout(timer); }
    }
    const j = this.store.getJob(id);
    const header = `[AGY-StepCode-Bridge | Job: ${id} | Status: ${j.status} | Model: ${j.model} | Effort: ${j.reasoningEffort} | Sandbox: ${j.sandbox} | Thread: ${j.threadId || 'none'}]`;
    const base = { header, jobId: id, status: j.status, phase: j.phase, cwd: j.cwd, model: j.model, reasoningEffort: j.reasoningEffort,
      sandbox: j.sandbox, threadId: j.threadId, recentSteps: j.steps.slice(-8), durationSec: j.durationMs / 1000, speed: j.speed };
    if (j.status === 'running') return { ...base, elapsedSec: (Date.now() - j.startedMono) / 1000, idleSec: (Date.now() - j.lastActivityMono) / 1000,
      livePreview: j.liveText.slice(-1500), reasoningPreview: j.reasoningBuffer.slice(-1200), hint: '使用 stepcode_wait 继续等待、追加指令或取消任务。' };
    return { ...base, response: j.responseText.slice(0, 60_000), responseTruncated: j.responseText.length > 60_000,
      fullResponseFile: join(this.store.paths.jobsDir, id + '.json'), tokenUsage: j.tokenUsage, changedFiles: j.changedFiles, diffStat: j.diffStat, error: j.error };
  }

  async manage({ action = 'list', threadId, sessionKey, conversationId, cwd }) {
    const access = this.hub.requireAccess({ conversationId, cwd });
    const cid = access.conversationId;
    if (action === 'list') return { threads: Object.values(this.store.getThreads()).filter((t) => t.conversationId === cid),
      activeJobs: this.store.listActiveJobs().filter((j) => j.conversationId === cid) };
    const meta = this.thread(threadId, sessionKey, cid);
    if (!meta || meta.conversationId !== cid) throw new Error('当前对话中找不到该 StepCode 会话。');
    const tid = meta.threadId;
    const keys = [`id:${tid}`];
    this.reserve(keys);
    let w;
    try {
      if (action === 'close') {
        this.store.deleteThreadMeta(tid);
        return { closed: true, threadId: tid };
      }
      if (!meta.sessionFile || !existsSync(meta.sessionFile)) throw new Error('StepCode 会话文件不存在。');
      w = await this.hub.pool.acquire(cwd || meta.cwd, 'read-only');
      await w.prepareSession(meta);
      this.hub.requireAccess({ conversationId: cid });
      if (action === 'read') return { threadId: tid, messages: (await w.request('get_messages')).messages || [] };
      if (action === 'compact') { await w.sessionCommand('compact'); return { compacted: true, threadId: tid }; }
      if (action === 'fork') {
        await w.sessionCommand('clone');
        const { sessionId, sessionFile } = await w.getState();
        if (!sessionId || sessionId === tid) throw new Error('StepCode 未创建分支会话。');
        this.store.saveThreadMeta(sessionId, { sessionFile, cwd: cwd || meta.cwd, forkedFrom: tid, conversationId: cid });
        return { threadId: sessionId, forkedFrom: tid };
      }
      throw new Error('不支持的会话操作。');
    } finally { if (w) this.hub.pool.release(w); this.locks.delete(keys[0]); }
  }
}
