import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, lstatSync, openSync, readSync, statSync } from 'node:fs';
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
const MAX_FILE_DIFF_BYTES = 24 * 1024;
const UNTRACKED_PREVIEW_BYTES = 8 * 1024;
const GIT_DIFF_OPTIONS = ['--no-ext-diff', '--no-textconv', '--no-renames', '--no-color', '--no-relative', '--src-prefix=a/', '--dst-prefix=b/'];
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
    const [status, head, worktreeRoot] = await Promise.all([
      git('status', '--porcelain=v1', '--no-renames', '-z', '--', '.'),
      git('rev-parse', '--verify', '--quiet', 'HEAD').catch(() => ''),
      git('rev-parse', '--show-toplevel'),
    ]);
    const base = head.trim() || createHash((await git('rev-parse', '--show-object-format').catch(() => '')).trim() === 'sha256' ? 'sha256' : 'sha1')
      .update('tree 0\0').digest('hex');
    let diff = '';
    let diffComplete = true;
    try {
      diff = await git('diff', ...GIT_DIFF_OPTIONS, base, '--', '.');
    } catch {
      diffComplete = false;
    }
    const patches = new Map();
    for (const patch of diff.split(/^(?=diff --git )/m).filter(Boolean)) {
      patches.set(patch.split('\n', 1)[0], patch);
    }
    return { status: new Set(status.split('\0').filter(Boolean)), patches, diffComplete, base, worktreeRoot: worktreeRoot.replace(/\r?\n$/, '') };
  } catch { return null; }
}

function capturedFilePatch(patches, path) {
  const oldPath = `a/${path}`;
  const newPath = `b/${path}`;
  return patches.get(`diff --git ${oldPath} ${newPath}`)
    ?? patches.get(`diff --git ${JSON.stringify(oldPath)} ${JSON.stringify(newPath)}`);
}

function patchStats(patch) {
  return {
    added: (patch.match(/^\+(?!\+)/gm) || []).length,
    removed: (patch.match(/^-(?!-)/gm) || []).length,
  };
}

function truncateUtf8(value, maxBytes) {
  const buffer = Buffer.from(String(value || ''), 'utf8');
  if (buffer.length <= maxBytes) return { text: buffer.toString('utf8'), truncated: false };
  const marker = '\n...[diff truncated]...\n';
  let end = Math.max(0, maxBytes - Buffer.byteLength(marker, 'utf8'));
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end--;
  return { text: buffer.subarray(0, end).toString('utf8') + marker, truncated: true };
}

function untrackedPatch(filePath, relativePath) {
  let fd;
  try {
    const info = lstatSync(filePath);
    if (!info.isFile()) return { patch: '', previewOnly: true, truncated: false };
    fd = openSync(filePath, 'r');
    const buffer = Buffer.alloc(UNTRACKED_PREVIEW_BYTES);
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    const text = buffer.subarray(0, read).toString('utf8');
    if (text.includes('\0')) return { patch: '', previewOnly: true, binary: true, truncated: false };
    const lines = text.replace(/\r\n/g, '\n').split('\n');
    if (lines.at(-1) === '') lines.pop();
    const body = lines.map((line) => `+${line}`).join('\n') + '\n';
    const patch = `diff --git a/${relativePath} b/${relativePath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relativePath}\n@@ -0,0 +1,${lines.length} @@\n${body}`;
    return { patch, previewOnly: true, truncated: info.size > read };
  } catch {
    return { patch: '', truncated: false };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

async function gitFilePatch(cwd, base, filePath) {
  try {
    const { stdout } = await exec('git', ['-c', 'core.quotepath=false', 'diff', ...GIT_DIFF_OPTIONS, base, '--', `:(top,literal)${filePath}`], {
      cwd, windowsHide: true, timeout: 5000, maxBuffer: 64 * 1024,
    });
    return { patch: stdout, truncated: false };
  } catch (err) {
    const patch = String(err?.stdout || '');
    return { patch, truncated: Boolean(patch) };
  }
}

async function gitChanges(before, cwd) {
  if (!before) return {};
  const after = await gitSnapshot(cwd);
  if (!after) return {};
  const patches = new Map([...after.patches].filter(([name, body]) => before.patches.get(name) !== body));
  const changedFiles = [...after.status].filter((row) => !after.diffComplete || !before.status.has(row) ||
    capturedFilePatch(patches, row.slice(3)) !== undefined).map((row) => ({ path: row.slice(3), status: row.slice(0, 2).trim() }));
  const fileDiffs = [];
  for (const file of changedFiles) {
    const untracked = file.status.includes('?');
    const cachedPatch = capturedFilePatch(after.patches, file.path);
    const generated = untracked
      ? untrackedPatch(resolve(after.worktreeRoot, file.path), file.path)
      : cachedPatch !== undefined ? { patch: cachedPatch, truncated: false } : await gitFilePatch(cwd, after.base, file.path);
    const limited = truncateUtf8(generated.patch, MAX_FILE_DIFF_BYTES);
    const binary = generated.binary || /^Binary files .* differ$/m.test(generated.patch);
    fileDiffs.push({
      ...file,
      ...patchStats(limited.text),
      patch: limited.text,
      untracked,
      truncated: generated.truncated || limited.truncated,
      ...(generated.previewOnly || binary ? { previewOnly: true } : {}),
      ...(binary ? { binary: true } : {}),
    });
  }
  const fullDiffText = [...patches.values()].join('');
  const diffText = fullDiffText || fileDiffs.map((file) => file.patch).join('');
  const untrackedStats = fileDiffs.filter((file) => file.untracked).reduce((sum, file) => ({
    added: sum.added + file.added,
    removed: sum.removed + file.removed,
  }), { added: 0, removed: 0 });
  const added = fullDiffText
    ? patchStats(fullDiffText).added + untrackedStats.added
    : fileDiffs.reduce((sum, file) => sum + file.added, 0);
  const removed = fullDiffText
    ? patchStats(fullDiffText).removed + untrackedStats.removed
    : fileDiffs.reduce((sum, file) => sum + file.removed, 0);
  return { changedFiles, fileDiffs, diffText, diffStat: changedFiles.length || diffText ? `${changedFiles.length} files · +${added} / −${removed}` : '' };
}

const blockText = (blocks, type) => (Array.isArray(blocks) ? blocks : [])
  .filter((b) => b?.type === type).map((b) => String(b[type] || '')).join('\n');

const COMMAND_TOOLS = new Set(['bash', 'powershell', 'run_command']);
const EDIT_TOOLS = new Set(['edit', 'edit_file', 'write', 'write_file', 'apply_patch']);

function shortText(value, max = 80) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function fileName(value) {
  return String(value || '').split(/[\\/]/).filter(Boolean).at(-1) || '';
}

function phaseForTool(name) {
  if (COMMAND_TOOLS.has(name)) return 'running_command';
  if (EDIT_TOOLS.has(name)) return 'editing_files';
  return 'running_tool';
}

function toolStepInfo(name, args = {}) {
  const toolName = String(name || 'tool');
  const file = args.path || args.filePath || args.file || args.target || args.filename || '';
  const command = String(args.command || args.cmd || '');
  const pattern = String(args.pattern || args.query || '');
  const target = String(args.path || args.directory || args.dir || args.target || '.');
  let label = toolName;
  if (['read', 'read_file'].includes(toolName)) label = `读取文件${fileName(file) ? ` · ${fileName(file)}` : ''}`;
  else if (['edit', 'edit_file', 'apply_patch'].includes(toolName)) label = `修改文件${fileName(file) ? ` · ${fileName(file)}` : ''}`;
  else if (['write', 'write_file'].includes(toolName)) label = `写入文件${fileName(file) ? ` · ${fileName(file)}` : ''}`;
  else if (toolName === 'grep') label = `搜索代码${pattern ? ` · ${shortText(pattern, 42)}` : ''}`;
  else if (['find', 'ls'].includes(toolName)) label = `查找/浏览目录 · ${shortText(target, 60)}`;
  else if (COMMAND_TOOLS.has(toolName)) {
    if (/(?:^|\s)--test(?:\s|$)/.test(command)) label = '运行单元测试';
    else if (/(?:^|\s)--check(?:\s|$)/.test(command)) label = '检查代码语法';
    else if (/\bgit\s+(?:status|diff|log)\b/i.test(command)) label = '查看 Git 状态';
    else label = `执行命令${command ? ` · ${shortText(command, 88)}` : ''}`;
  }
  return {
    toolName,
    kind: COMMAND_TOOLS.has(toolName) ? 'command' : 'tool',
    label,
    command: command || String(file || pattern || ''),
    phase: phaseForTool(toolName),
  };
}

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

const usageNumber = (value) => Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : 0;

function canonicalUsage(raw = {}) {
  return {
    input: usageNumber(raw?.input ?? raw?.inputTokens),
    output: usageNumber(raw?.output ?? raw?.outputTokens),
    cacheRead: usageNumber(raw?.cacheRead ?? raw?.cachedInputTokens),
    cacheWrite: usageNumber(raw?.cacheWrite ?? raw?.cacheWriteTokens),
    total: usageNumber(raw?.total ?? raw?.totalTokens),
  };
}

function hasUsage(raw = {}) {
  return Object.values(canonicalUsage(raw)).some((value) => value > 0);
}

function accumulateUsage(total, raw = {}) {
  const next = canonicalUsage(raw);
  return {
    input: usageNumber(total?.input) + next.input,
    output: usageNumber(total?.output) + next.output,
    cacheRead: usageNumber(total?.cacheRead) + next.cacheRead,
    cacheWrite: usageNumber(total?.cacheWrite) + next.cacheWrite,
    total: usageNumber(total?.total) + next.total,
  };
}

function subtractUsage(after = {}, before = {}) {
  const a = canonicalUsage(after);
  const b = canonicalUsage(before);
  const diff = Object.fromEntries(Object.keys(a).map((key) => [key, Math.max(0, a[key] - b[key])]));
  if (!diff.total) diff.total = diff.input + diff.output + diff.cacheRead + diff.cacheWrite;
  return diff;
}

function normalizeContextUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const tokens = usageNumber(raw.tokens ?? raw.used ?? raw.contextTokens);
  const contextWindow = usageNumber(raw.contextWindow ?? raw.window ?? raw.maxContextTokens);
  const percent = usageNumber(raw.percent) || (tokens > 0 && contextWindow > 0 ? tokens / contextWindow * 100 : 0);
  if (!tokens && !contextWindow && !percent) return null;
  return { tokens, contextWindow, percent: Math.min(100, Math.round(percent * 1000) / 1000) };
}

function reportedCost(value) {
  const raw = value?.total ?? value;
  if (typeof raw !== 'number' && (typeof raw !== 'string' || !raw.trim())) return null;
  const amount = Number(raw);
  return Number.isFinite(amount) && amount >= 0 ? amount : null;
}

function usageFrom(stats = {}, last, baseline = null, aggregated = null, aggregatedCost = null) {
  const sessionCost = reportedCost(stats?.cost);
  const beforeCost = reportedCost(baseline?.cost);
  const deltaCost = sessionCost != null && beforeCost != null && sessionCost >= beforeCost ? sessionCost - beforeCost : null;
  const turnCost = deltaCost ?? aggregatedCost;
  const cost = turnCost ?? sessionCost;
  if (!hasUsage(stats?.tokens) && !hasUsage(aggregated) && !hasUsage(last) && cost == null && !stats?.contextUsage) return null;
  const after = canonicalUsage(stats?.tokens);
  const before = canonicalUsage(baseline?.tokens);
  const turn = canonicalUsage(aggregated);
  const afterTotal = after.total || after.input + after.output + after.cacheRead + after.cacheWrite;
  const beforeTotal = before.total || before.input + before.output + before.cacheRead + before.cacheWrite;
  const hasStatsDelta = Boolean(baseline?.tokens && hasUsage(after) && afterTotal > beforeTotal);
  const raw = hasStatsDelta ? subtractUsage(stats.tokens, baseline.tokens) : hasUsage(turn) ? turn : hasUsage(after) ? after : canonicalUsage(last);
  const currency = deltaCost == null && aggregatedCost != null
    ? (last?.cost?.currency ?? last?.costCurrency) : (stats?.cost?.currency ?? stats?.costCurrency);
  return {
    ...normalizeTokenUsage(raw),
    cost,
    costScope: turnCost != null ? 'turn' : sessionCost != null ? 'session' : null,
    ...(typeof currency === 'string' && currency ? { costCurrency: currency } : {}),
    contextUsage: normalizeContextUsage(stats?.contextUsage),
    usageScope: hasStatsDelta ? 'turn_delta' : hasUsage(turn) ? 'turn' : stats?.tokens ? 'session' : 'turn',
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
    const match = id ? (Object.hasOwn(threads, id) ? threads[id] : null)
      : key ? Object.values(threads).find((t) => t?.sessionKey === key && t.conversationId === conversationId) : null;
    return typeof match?.threadId === 'string' && match.threadId ? match : null;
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
    const rt = {
      jobId, keys, cwd, convId, sessionKey, mode, sandbox, resolved, meta,
      promptPreview: fullPrompt.slice(0, 48),
      worker: null, submitted: false, accepted: false, cancelled: false, cancelReason: null,
      promptSentMono: null, ttftMs: null, lastSpeedUpdateMono: 0, cancelTimer: null,
      queuedSteers: [], speedTracker: new OutputSpeedTracker(),
    };
    try {
      this.store.createJob({ jobId, mode, sandbox, cwd, model: resolved.model, reasoningEffort: resolved.reasoningEffort,
        modelFullId: resolved.fullId, selectionSource: resolved.source, autoSelected: resolved.autoSelected,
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
      model: rt.resolved.model, modelFullId: rt.resolved.fullId, reasoningEffort: rt.resolved.reasoningEffort, sandbox: rt.sandbox,
      title: this.store.getConversationState(rt.convId)?.title || rt.promptPreview || '',
    });
    this.store.updateActiveJob(rt.jobId, { threadId });
    if (rt.convId) this.store.updateConversationState(rt.convId, { lastThreadId: threadId });
  }

  async execute(rt, prompt) {
    const { jobId, resolved, cwd } = rt;
    const turn = {
      index: 0, finalText: '', live: '', thinking: '', last: null,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: null, costComplete: true,
    };
    let status = 'completed', error = null, tokenUsage = null, diffs = {}, timer, baselineStats = null;
    try {
      const before = rt.sandbox === 'read-only' ? null : await gitSnapshot(cwd);
      if (rt.cancelled) throw new Error('已取消');
      const tier = rt.sandbox === 'read-only' ? 'read-only' : 'full';
      this.store.updateActiveJob(jobId, { phase: 'connecting' });
      const w = await this.hub.pool.acquire(cwd, tier, (reserved) => { rt.worker = reserved; });
      if (rt.cancelled) throw new Error('已取消');
      this.store.updateActiveJob(jobId, { phase: rt.meta?.threadId ? 'resuming_thread' : 'starting_thread' });
      const prepared = await w.prepareSession(rt.meta);
      this.recordSession(rt, prepared);
      await w.request('set_model', { provider: resolved.provider, modelId: resolved.modelId });
      await w.request('set_thinking_level', { level: resolved.reasoningEffort });
      this.hub.requireAccess({ conversationId: rt.convId });
      if (rt.cancelled) throw new Error('已取消');
      const settings = this.store.getSettings();
      if (settings.idleTimeoutSec || settings.maxRuntimeSec) {
        timer = setInterval(() => {
          const job = this.store.getActiveJob(jobId);
          if (!job || rt.cancelled) return;
          if (settings.idleTimeoutSec && Date.now() - job.lastActivityMono > settings.idleTimeoutSec * 1000) {
            void this.cancel(rt, 'idle_timeout').catch(() => {});
          } else if (settings.maxRuntimeSec && Date.now() - job.startedMono > settings.maxRuntimeSec * 1000) {
            void this.cancel(rt, 'max_runtime').catch(() => {});
          }
        }, 1000);
        timer.unref();
      }
      if ((prepared?.messageCount > 0 || rt.meta?.threadId) && !rt.cancelled) {
        try { baselineStats = await w.request('get_session_stats'); } catch {}
      } else if (!rt.meta && prepared?.messageCount === 0) {
        baselineStats = { cost: 0 };
      }
      if (rt.cancelled) throw new Error('已取消');
      this.store.updateActiveJob(jobId, { phase: 'running_turn' });
      rt.submitted = true;
      rt.promptSentMono = Date.now();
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
      this.store.updateActiveJob(jobId, { phase: 'finalizing' });
      const [textResult, statsResult] = await Promise.allSettled([w.request('get_last_assistant_text'), w.request('get_session_stats')]);
      if (!turn.finalText && !turn.live) turn.finalText = textResult.value?.text || '';
      const stats = statsResult.value || {};
      if (statsResult.status === 'rejected') this.store.appendStep(jobId, 'system', '会话统计暂不可用', statsResult.reason.message);
      if (stats.sessionFile) w.sessionFile = stats.sessionFile;
      this.recordSession(rt, stats);
      tokenUsage = usageFrom(stats, turn.last?.usage, baselineStats, turn.usage, turn.costComplete ? turn.cost : null);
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
      if (rt.cancelTimer) clearTimeout(rt.cancelTimer);
      if (rt.worker) this.hub.pool.release(rt.worker);
      const active = this.store.getActiveJob(jobId);
      const speed = rt.speedTracker.finish({ outputTokens: tokenUsage?.outputTokens, durationMs: active?.durationMs || 0 });
      this.store.finishJob(jobId, {
        status: rt.cancelled ? 'cancelled' : status, error: rt.cancelled ? null : error,
        responseText: turn.finalText || turn.live, tokenUsage, threadId: rt.threadId, ...diffs,
        speed, genDurationMs: Math.round(rt.speedTracker.genDurationMs),
        ttftMs: rt.ttftMs, cancelReason: rt.cancelReason,
      });
    }
  }

  recordSpeed(rt, delta) {
    const speed = rt.speedTracker.addDelta(delta);
    const now = Date.now();
    if (rt.lastSpeedUpdateMono && now - rt.lastSpeedUpdateMono < 100) return;
    rt.lastSpeedUpdateMono = now;
    this.store.updateActiveJob(rt.jobId, {
      speed,
      genDurationMs: Math.round(rt.speedTracker.genDurationMs),
      lastStreamMono: rt.speedTracker.lastDeltaAt,
    });
  }

  event(rt, turn, msg) {
    const id = rt.jobId;
    if (msg.type === 'agent_settled') {
      rt.settled = true;
      if (rt.cancelTimer) clearTimeout(rt.cancelTimer);
    }
    this.store.touchActiveJob(id);
    const markTtft = () => {
      if (rt.ttftMs != null || !Number.isFinite(rt.promptSentMono)) return;
      rt.ttftMs = Math.max(0, Date.now() - rt.promptSentMono);
      this.store.updateActiveJob(id, { ttftMs: rt.ttftMs });
    };
    if (msg.type === 'message_start' && msg.message?.role === 'assistant') {
      turn.index++;
      turn.live = ''; turn.thinking = ''; turn.finalText = '';
      rt.speedTracker.startMessage();
      this.store.updateActiveJob(id, { liveText: '', reasoningBuffer: '' });
    }
    if (msg.type === 'message_update') {
      const ev = msg.assistantMessageEvent || {};
      if (ev.type === 'text_delta' && typeof ev.delta === 'string' && ev.delta) {
        turn.live += ev.delta;
        this.store.appendLiveDelta(id, 'liveText', ev.delta);
        this.store.updateActiveJob(id, { phase: 'responding' });
        if (ev.delta.trim()) markTtft();
      }
      if (ev.type === 'thinking_delta' && ev.delta) {
        turn.thinking += ev.delta;
        this.store.appendLiveDelta(id, 'reasoningBuffer', ev.delta);
        this.store.upsertStep(id, `thinking_${turn.index}`, { kind: 'reasoning', status: 'running', label: '思考中', detail: turn.thinking.slice(-1200) });
        this.store.updateActiveJob(id, { phase: 'thinking' });
      }
      if (['text_delta', 'thinking_delta', 'toolcall_delta'].includes(ev.type)) {
        const delta = typeof ev.delta === 'string' ? ev.delta : ev.delta == null ? '' : JSON.stringify(ev.delta);
        if (delta) {
          if (ev.type === 'toolcall_delta') {
            this.store.updateActiveJob(id, { phase: 'running_turn' });
          }
          this.recordSpeed(rt, delta);
        }
      }
      if (ev.type === 'toolcall_start') {
        const info = toolStepInfo(ev.toolName, ev.args || {});
        this.store.upsertStep(id, ev.id, { ...info, status: 'running' });
        this.store.updateActiveJob(id, { phase: info.phase });
      }
    }
    if (/^tool_execution_(start|update|end)$/.test(msg.type)) {
      const info = toolStepInfo(msg.toolName, msg.args || {});
      const content = msg.result?.content || msg.partialResult?.content;
      const ended = msg.type.endsWith('_end');
      this.store.upsertStep(id, msg.toolCallId, {
        ...info,
        label: msg.args ? info.label : undefined,
        status: ended ? (msg.isError ? 'failed' : 'done') : 'running',
        detail: blockText(content, 'text') || (msg.args ? JSON.stringify(msg.args) : ''),
        exitCode: msg.exitCode ?? msg.result?.exitCode ?? msg.partialResult?.exitCode ?? null,
      });
      this.store.updateActiveJob(id, { phase: ended ? 'running_turn' : info.phase });
    }
    if (msg.type === 'message_end' && msg.message?.role === 'assistant') {
      turn.last = msg.message;
      turn.finalText = blockText(msg.message.content, 'text');
      const thinking = blockText(msg.message.content, 'thinking');
      turn.usage = accumulateUsage(turn.usage, msg.message.usage);
      const messageCost = reportedCost(msg.message.usage?.cost);
      if (messageCost == null) turn.costComplete = false;
      else turn.cost = (turn.cost ?? 0) + messageCost;
      const speed = rt.speedTracker.endMessage(msg.message.usage);
      const tokenUsage = usageFrom({}, turn.last?.usage, null, turn.usage, turn.costComplete ? turn.cost : null);
      this.store.updateActiveJob(id, {
        liveText: turn.finalText || turn.live, reasoningBuffer: thinking || turn.thinking,
        speed, genDurationMs: Math.round(rt.speedTracker.genDurationMs), tokenUsage,
      });
      if (thinking || turn.thinking) this.store.upsertStep(id, `thinking_${turn.index}`, { kind: 'reasoning', label: '思考', detail: thinking || turn.thinking });
    }
    if (msg.type === 'extension_ui_request' && (msg.method === 'notify' || msg.method === 'setStatus')) {
      const text = msg.message || msg.statusText;
      if (text) this.store.appendStep(id, 'system', text);
    }
    if (msg.type === 'auto_retry_start') this.store.appendStep(id, 'system', '自动重试中', msg.message || msg.error || '');
    if (msg.type === 'compaction_start') this.store.appendStep(id, 'system', '压缩上下文中', msg.message || '');
  }

  async cancel(rt, reason = 'manual') {
    if (rt.cancelled || rt.settled) return false;
    rt.cancelled = true;
    rt.cancelReason = ['manual', 'idle_timeout', 'max_runtime'].includes(reason) ? reason : 'manual';
    this.store.updateActiveJob(rt.jobId, { phase: 'cancelling', cancelReason: rt.cancelReason });
    if (!rt.submitted) { rt.worker?.close(); return true; }
    if (rt.cancelTimer) clearTimeout(rt.cancelTimer);
    rt.cancelTimer = setTimeout(() => {
      if (!rt.settled) rt.worker?.close(new Error('终止任务超时。'));
    }, 3000);
    rt.cancelTimer.unref?.();
    try { await rt.worker.cancel(); }
    catch (err) { rt.worker?.close(err); }
    return true;
  }

  async wait(jobId, { waitSec = 90, steer, cancel, conversationId } = {}) {
    const job = this.store.getJob(jobId);
    if (!job) throw new Error('找不到任务。');
    const caller = this.hub.requireAccess({ conversationId: conversationId || this.hub.activeId || job.conversationId });
    if (caller.conversationId !== job.conversationId) throw new Error('任务属于其他对话。');
    const rt = this.jobs.get(jobId);
    if (cancel) {
      const cancelAccepted = Boolean(rt && job.phase !== 'finalizing' && await this.cancel(rt));
      return { ...await this.waitResult(jobId, waitSec), cancelAccepted };
    }
    if (rt && steer?.trim()) {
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
    if (!j) throw new Error('找不到任务。');
    const header = `[AGY-StepCode-Bridge | Job: ${id} | Status: ${j.status} | Model: ${j.model} | Effort: ${j.reasoningEffort} | Sandbox: ${j.sandbox} | Thread: ${j.threadId || 'none'}]`;
    const base = { header, jobId: id, status: j.status, phase: j.phase, cwd: j.cwd, model: j.model, reasoningEffort: j.reasoningEffort,
      selectionSource: j.selectionSource || null, autoSelected: j.autoSelected || null,
      sandbox: j.sandbox, threadId: j.threadId, ...(j.modelFullId ? { modelFullId: j.modelFullId } : {}),
      ttftMs: j.ttftMs ?? null, cancelReason: j.cancelReason || null,
      recentSteps: j.steps.slice(-8), durationSec: j.durationMs / 1000, speed: j.speed };
    if (j.status === 'running') return { ...base, elapsedSec: (Date.now() - j.startedMono) / 1000, idleSec: (Date.now() - j.lastActivityMono) / 1000,
      livePreview: j.liveText.slice(-1500), reasoningPreview: j.reasoningBuffer.slice(-1200), hint: '使用 stepcode_wait 继续等待、追加指令或取消任务。' };
    return { ...base, response: j.responseText.slice(0, 60_000), responseTruncated: j.responseText.length > 60_000,
      fullResponseFile: join(this.store.paths.jobsDir, id + '.json'), tokenUsage: j.tokenUsage, changedFiles: j.changedFiles,
      fileDiffs: j.fileDiffs || [], diffStat: j.diffStat, error: j.error };
  }

  async manage({ action = 'list', threadId, sessionKey, conversationId, cwd }) {
    const access = this.hub.requireAccess({ conversationId, cwd });
    const cid = access.conversationId;
    if (action === 'list') return { threads: Object.values(this.store.getThreads()).filter((t) => typeof t?.threadId === 'string' && t.threadId && t.conversationId === cid),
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
      if (!meta.sessionFile || !existsSync(meta.sessionFile)) {
        throw new Error('原会话文件已丢失，请新建会话或清除旧线程绑定');
      }
      w = await this.hub.pool.acquire(cwd || meta.cwd, 'read-only');
      await w.prepareSession(meta);
      this.hub.requireAccess({ conversationId: cid });
      if (action === 'read') return { threadId: tid, thread: this.store.getThreads()[tid], messages: (await w.request('get_messages')).messages || [] };
      if (action === 'compact') { await w.sessionCommand('compact'); return { compacted: true, threadId: tid, thread: this.store.getThreads()[tid] }; }
      if (action === 'fork') {
        await w.sessionCommand('clone');
        const { sessionId, sessionFile } = await w.getState();
        if (!sessionId || sessionId === tid) throw new Error('StepCode 未创建分支会话。');
        this.store.saveThreadMeta(sessionId, {
          sessionFile, cwd: cwd || meta.cwd, forkedFrom: tid, conversationId: cid,
          model: meta.model, modelFullId: meta.modelFullId, reasoningEffort: meta.reasoningEffort, sandbox: meta.sandbox,
          title: meta.title || this.store.getConversationState(cid)?.title || '',
        });
        return { threadId: sessionId, forkedFrom: tid, thread: this.store.getThreads()[sessionId] };
      }
      throw new Error('不支持的会话操作。');
    } finally { if (w) this.hub.pool.release(w); this.locks.delete(keys[0]); }
  }
}
