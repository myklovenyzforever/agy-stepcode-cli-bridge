import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { lstat, mkdtemp, open, readlink, rmdir, unlink, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { apiError, retryTransient, resolveWorkspacePath } from './paths.mjs';
import { modelRef } from './stepcode-config.mjs';
import { buildFileRefContext } from './file-tools.mjs';

const exec = promisify(execFile);
const waitMs = (sec, fallback) => 1000 * Math.max(0, Math.min(120, Number.isFinite(Number(sec ?? NaN)) ? Number(sec) : fallback));
const SPEED_WINDOW_MS = 4000;
const SPEED_IDLE_MS = 3000;
const SPEED_MIN_WINDOW_MS = 500;
const SPEED_PEAK_MIN_WINDOW_MS = 400;
const SPEED_PEAK_MIN_TOKENS = 5;
const MAX_FILE_DIFF_BYTES = 512 * 1024;
const SNAPSHOT_FILE_BYTES = 256 * 1024;
const SNAPSHOT_TOTAL_BYTES = 4 * 1024 * 1024;
const SNAPSHOT_PATHS = 512;
const PRIVATE_PATHS = [':(exclude,glob,icase)**/.env', ':(exclude,glob,icase)**/.env.*', ':(exclude,glob,icase)**/rules/AGENTS.local.md'];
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
    const latest = this.samples.at(-1);
    if (latest && now - latest.at < 50) latest.tokens += tokens;
    else this.samples.push({ at: now, tokens });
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

function git(cwd, args, signal, maxBuffer = SNAPSHOT_TOTAL_BYTES) {
  return exec('git', ['-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false', ...args], {
    cwd, windowsHide: true, timeout: 5000, signal, encoding: 'buffer', maxBuffer,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  }).then((r) => r.stdout);
}

const missing = () => ({ mode: '000000', data: Buffer.alloc(0), hash: null });
const contentHash = (data) => createHash('sha256').update(data).digest('hex');

async function workingFile(root, path, budget, signal) {
  signal?.throwIfAborted();
  const full = resolve(root, path);
  let info;
  try { info = await lstat(full); } catch (err) { if (err.code === 'ENOENT') return missing(); throw err; }
  const mode = info.isSymbolicLink() ? '120000' : info.mode & 0o111 ? '100755' : '100644';
  if ((!info.isFile() && !info.isSymbolicLink()) || info.size > Math.min(SNAPSHOT_FILE_BYTES, budget.left)) {
    return { mode, partial: true, hash: [info.ino, info.size, info.mtimeMs].join('/') };
  }
  let data;
  if (info.isSymbolicLink()) data = Buffer.from(await readlink(full));
  else {
    const fd = await open(full, 'r');
    try {
      data = Buffer.alloc(info.size);
      let count = 0;
      while (count < data.length) {
        signal?.throwIfAborted();
        const { bytesRead } = await fd.read(data, count, data.length - count, count);
        if (!bytesRead) break;
        count += bytesRead;
      }
      const end = await fd.stat();
      if (end.ino !== info.ino || end.size !== info.size || end.mtimeMs !== info.mtimeMs || count !== data.length) return { mode, partial: true, hash: null };
    } finally { await fd.close(); }
  }
  budget.left -= data.length;
  return { mode, data, hash: contentHash(data) };
}

function snapshotExclusions(cwd, hub) {
  const paths = hub.store.paths;
  const privatePaths = [paths.jobsDir, paths.clientsDir, paths.conversationsDir, paths.leaseFile, paths.lockFile,
    paths.settingsFile, paths.threadsFile, paths.conversationsFile, paths.historyIndexFile, hub.store.versionFile,
    ...(hub.home ? ['auth.json', 'models.json', 'step-login.json'].map((name) => join(hub.home, name)) : [])];
  const localPaths = privatePaths.map((p) => relative(cwd, p)).filter((p) => p && !isAbsolute(p) && p !== '..' && !p.startsWith('..' + sep));
  return [...PRIVATE_PATHS, ...localPaths.map((p) => ':(exclude,literal)' + p.split(sep).join('/'))];
}

async function gitSnapshot(cwd, signal, exclusions) {
  try {
    const paths = ['--', '.', ...exclusions];
    const [root, head, status, staged] = await Promise.all([
      git(cwd, ['rev-parse', '--show-toplevel'], signal),
      git(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD'], signal).catch((e) => { if (e.code === 1) return ''; throw e; }),
      git(cwd, ['status', '--porcelain=v1', '--untracked-files=all', '--no-renames', '-z', ...paths], signal),
      git(cwd, ['diff', '--cached', '--raw', '--no-renames', '--no-abbrev', '-z', '--no-relative', ...paths], signal),
    ]);
    const rows = status.toString().split('\0').filter(Boolean);
    const index = new Map(), fields = staged.toString().split('\0');
    for (let i = 0; i + 1 < fields.length; i += 2) index.set(fields[i + 1], fields[i]);
    const snap = { exclusions, root: root.toString().trimEnd(), head: head.toString().trim(), index, files: new Map(), partial: rows.length > SNAPSHOT_PATHS };
    const budget = { left: SNAPSHOT_TOTAL_BYTES };
    for (const row of rows.slice(0, SNAPSHOT_PATHS)) {
      const path = row.slice(3);
      const entry = await workingFile(snap.root, path, budget, signal);
      snap.files.set(path, { ...entry, status: row.slice(0, 2) });
      snap.partial ||= Boolean(entry.partial);
    }
    return snap;
  } catch (err) { signal?.throwIfAborted(); return null; }
}

async function committedFile(snapshot, path, budget, signal) {
  if (!snapshot.head) return missing();
  const entry = (await git(snapshot.root, ['ls-tree', '-z', snapshot.head, '--', ':(literal)' + path], signal)).toString();
  if (!entry) return missing();
  const [mode, type, oid] = entry.split('\t')[0].split(' ');
  return blobFile(snapshot, { mode, type, oid }, budget, signal);
}

async function indexFile(snapshot, path, budget, signal) {
  const index = snapshot.index.get(path);
  if (!index) return committedFile(snapshot, path, budget, signal);
  const [, mode, , oid] = index.split(' ');
  if (/^0+$/.test(oid)) return missing();
  return blobFile(snapshot, { mode, type: 'blob', oid }, budget, signal);
}

async function blobFile(snapshot, { mode, type, oid }, budget, signal) {
  if (type !== 'blob') return { mode, partial: true, hash: oid };
  const size = Number(await git(snapshot.root, ['cat-file', '-s', oid], signal));
  if (size > Math.min(SNAPSHOT_FILE_BYTES, budget.left)) return { mode, partial: true, hash: oid };
  const data = await git(snapshot.root, ['cat-file', 'blob', oid], signal, SNAPSHOT_FILE_BYTES + 1);
  budget.left -= data.length;
  return { mode, data, hash: contentHash(data) };
}

async function netPatch(dir, path, a, b, signal, limit) {
  const file = { path, added: 0, removed: 0, patch: '', truncated: false };
  if (!a.data || !b.data) return { ...file, truncated: true, previewOnly: true };
  if (a.data.includes(0) || b.data.includes(0)) return { ...file, binary: true, previewOnly: true };
  const old = join(dir, 'old'), next = join(dir, 'new');
  await Promise.all([writeFile(old, a.data, { signal }), writeFile(next, b.data, { signal })]);
  let hunks = '';
  try { await git(dir, ['diff', '--no-index', ...GIT_DIFF_OPTIONS, '--ignore-cr-at-eol', '--', old, next], signal, 2 * SNAPSHOT_FILE_BYTES + 4096); }
  catch (err) {
    if (err.code !== 1) throw err;
    const diff = err.stdout.toString();
    const start = diff.indexOf('\n@@ ');
    if (start >= 0) hunks = diff.slice(start + 1);
  }
  file.added = (hunks.match(/^\+/gm) || []).length;
  file.removed = (hunks.match(/^-/gm) || []).length;
  const modes = a.mode !== b.mode ? 'old mode ' + a.mode + '\nnew mode ' + b.mode + '\n' : '';
  const text = 'diff --git a/' + path + ' b/' + path + '\n' + modes + '--- ' + (a.hash === null ? '/dev/null' : 'a/' + path) +
    '\n+++ ' + (b.hash === null ? '/dev/null' : 'b/' + path) + '\n' + hunks;
  const encoded = Buffer.from(text);
  if (encoded.length <= limit) file.patch = text;
  else {
    if (limit < 20) return { ...file, truncated: true };
    let n = limit - 20;
    while (n && (encoded[n] & 0xc0) === 0x80) n--;
    file.patch = encoded.toString('utf8', 0, n) + '\n[diff truncated]\n';
    file.truncated = true;
  }
  return file;
}

async function gitChanges(before, cwd, archiveDir, appendPatch, byteLimit) {
  let added = 0, removed = 0;
  const result = { changedFiles: [], diffStat: '', diffAttribution: 'unattributable',
    diffNote: '缺少可比较的 Git 基线。' };
  if (!before) return result;
  const controller = new AbortController(), signal = controller.signal;
  let timer;
  const capture = async () => {
    const after = await gitSnapshot(cwd, signal, before.exclusions);
    if (!after || after.root !== before.root) return result;
    const paths = new Set([...before.files.keys(), ...after.files.keys()]);
    if (before.head !== after.head) {
      // Compare an unborn HEAD to the empty tree even when the job creates several commits.
      const objectFormat = (before.head || after.head).length === 64 ? 'sha256' : 'sha1';
      const emptyTree = createHash(objectFormat).update('tree 0\0').digest('hex');
      const range = ['diff', '--name-only', '--no-renames', '--no-relative', '-z', before.head || emptyTree, after.head || emptyTree];
      const extra = await git(cwd, [...range, '--', '.', ...before.exclusions], signal);
      for (const path of extra.toString().split('\0').filter(Boolean)) paths.add(path);
    }
    let partial = before.partial || after.partial || paths.size > SNAPSHOT_PATHS;
    const budget = { left: SNAPSHOT_TOTAL_BYTES };
    const dir = await mkdtemp(join(archiveDir, '.diff-'));
    let patchBytes = 0;
    try {
      for (const path of [...paths].slice(0, SNAPSHOT_PATHS)) {
        signal.throwIfAborted();
        let a = before.files.get(path) || await committedFile(before, path, budget, signal);
        let b = after.files.get(path) || await workingFile(after.root, path, budget, signal);
        let basis = 'worktree';
        if (a.hash === b.hash && a.mode === b.mode) {
          if (before.index.get(path) === after.index.get(path) && before.head === after.head) continue;
          a = await indexFile(before, path, budget, signal);
          b = await indexFile(after, path, budget, signal);
          if (a.hash === b.hash && a.mode === b.mode) continue;
          basis = 'index';
        }
        const status = after.files.get(path)?.status?.trim() || (b.mode === '000000' ? 'D' : a.mode === '000000' ? 'A' : 'M');
        const file = { path, status, basis };
        let patch = { patch: '', truncated: true, added: 0, removed: 0 };
        if (patchBytes < byteLimit) patch = await netPatch(dir, path, a, b, signal, Math.min(MAX_FILE_DIFF_BYTES, byteLimit - patchBytes));
        signal.throwIfAborted();
        result.changedFiles.push(file);
        appendPatch({ ...file, ...patch, untracked: status === '??' });
        added += patch.added;
        removed += patch.removed;
        patchBytes += Buffer.byteLength(patch.patch);
        partial ||= Boolean(a.partial || b.partial || patch.truncated);
      }
    } finally {
      await Promise.allSettled(['old', 'new'].map((name) => unlink(join(dir, name))));
      await rmdir(dir);
    }
    result.diffAttribution = partial ? 'incomplete' : 'observed';
    result.diffNote = partial ? '部分路径、文件快照或补丁达到采集上限。' : '按任务前后工作树及暂存区比较，同时发生的外部编辑也会被观察到。';
    return result;
  };
  try {
    await Promise.race([capture(), new Promise((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new Error('timeout')); }, 1500);
    })]);
  } catch {
    result.diffAttribution = 'incomplete';
    result.diffNote = 'Git 采集超时或工作树发生变化，仅返回已核对的路径。';
  } finally { clearTimeout(timer); }
  if (result.changedFiles.length) {
    result.diffStat = result.changedFiles.length + ' files · +' + added + ' / −' + removed;
  }
  return result;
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

  workerAccount({ provider, modelId }) {
    this.hub.refreshLocal();
    if (this.hub.local.incompleteTransaction) throw apiError('CONFIG_TRANSACTION_INCOMPLETE', this.hub.local.incompleteTransaction.message);
    const account = this.hub.local.credentials(provider, modelId);
    if (!account.apiKey && (provider !== 'stepfun' || !account.baseUrl || new URL(account.baseUrl).origin !== 'https://api.stepfun.com')) {
      throw apiError('PROVIDER_KEY_UNBOUND', '请为此服务商及其模型来源绑定凭据。', { provider }, 403);
    }
    return { provider, allowGlobalKey: account.usesGlobalKey };
  }

  async start(params = {}) {
    const { prompt, sessionKey = null, threadId = null } = params;
    const access = this.hub.requireAccess(params);
    if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('prompt is required');
    const convId = access.conversationId;
    const meta = this.thread(threadId, sessionKey, convId);
    if (threadId && !meta) throw new Error('找不到指定的 StepCode 会话。');
    if (meta?.conversationId && convId !== meta.conversationId) throw new Error('StepCode 会话属于其他对话。');
    const workspace = meta?.cwd || this.store.getConversationState(convId)?.workspacePath;
    const cwd = resolveWorkspacePath(params.cwd || '.', workspace || process.cwd());
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw apiError('WORKSPACE_REQUIRED', '工作目录不存在。', { resolvedRoot: cwd });
    const mode = params.mode || 'code';
    if (!['ask','review','code'].includes(mode)) throw new Error('不支持的任务模式。');
    const resolved = this.hub.resolveEffectiveParams({ ...params, mode, conversationId: convId });
    const sandbox = resolved.sandbox;
    const account = this.workerAccount(resolved);
    const files = await Promise.all((params.files || []).slice(0, 12).map(async (f) => {
      const item = typeof f === 'string' ? { path: f } : f;
      return { ...item, path: await this.hub.publicFile(resolveWorkspacePath(item.path, cwd), cwd) };
    }));
    const { contextBlock, inspectedFiles } = await buildFileRefContext(files, { cwd });
    const roots = (params.readableRoots || []).map((root) => resolveWorkspacePath(root, cwd));
    const fullPrompt = this.hub.privacy.text(prompt.trim() + contextBlock + (roots.length ? `\n\nAdditional readable directories:\n${roots.join('\n')}` : ''));
    const keys = [meta && `id:${meta.threadId}`, sessionKey && JSON.stringify([convId,sessionKey])].filter(Boolean);
    this.reserve(keys);
    const jobId = `job_${randomUUID()}`;
    const rt = {
      jobId, keys, cwd, convId, sessionKey, mode, sandbox, resolved, account, meta, confirmFullAccess: params.confirmFullAccess === true,
      promptPreview: fullPrompt.slice(0, 48),
      worker: null, submitted: false, accepted: false, cancelled: false, cancelReason: null,
      promptSentMono: null, ttftMs: null, lastSpeedUpdateMono: 0, cancelTimer: null,
      controller: new AbortController(), steerRequests: new Set(), queuedSteers: [], speedTracker: new OutputSpeedTracker(),
    };
    try {
      await retryTransient(() => this.store.createJob({ jobId, mode, sandbox, cwd, model: resolved.model, reasoningEffort: resolved.reasoningEffort,
        modelFullId: resolved.fullId, selectionSource: resolved.source, autoSelected: resolved.autoSelected,
        prompt: fullPrompt, conversationId: convId, conversationTitle: this.store.getConversationState(convId)?.title, sessionKey,
        threadId: meta?.threadId, files: inspectedFiles, readableRoots: roots }));
    } catch (err) { for (const key of keys) this.locks.delete(key); throw err; }
    this.jobs.set(jobId, rt);
    rt.done = this.execute(rt, fullPrompt).finally(() => {
      for (const key of rt.keys) this.locks.delete(key);
      this.jobs.delete(jobId);
    });
    return this.waitResult(jobId, params.waitSec ?? this.store.getSettings().defaultWaitSec, params);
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
    let status = 'completed', error = null, tokenUsage = null, before = null, timer, probeTimer, baselineStats = null;
    try {
      if (rt.cancelled) throw new Error('已取消');
      const tier = rt.sandbox;
      this.store.updateActiveJob(jobId, { phase: 'connecting' });
      const w = await this.hub.pool.acquire(cwd, tier, (reserved) => { rt.worker = reserved; }, { ...rt.account, signal: rt.controller?.signal });
      if (rt.cancelled) throw new Error('已取消');
      this.store.updateActiveJob(jobId, { phase: rt.meta?.threadId ? 'resuming_thread' : 'starting_thread' });
      const prepared = await w.prepareSession(rt.meta);
      await retryTransient(() => this.recordSession(rt, prepared));
      await w.request('set_model', { provider: resolved.provider, modelId: resolved.modelId });
      await w.request('set_thinking_level', { level: resolved.reasoningEffort });
      this.hub.requireAccess({ conversationId: rt.convId });
      if (rt.cancelled) throw new Error('已取消');
      const settings = this.store.getSettings();
      if (settings.idleTimeoutSec || settings.maxRuntimeSec) {
        timer = setInterval(() => {
          const job = this.store.getJobTiming(jobId);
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
      before = await gitSnapshot(cwd, rt.controller?.signal, snapshotExclusions(cwd, this.hub));
      if (rt.account) {
        this.hub.resolveEffectiveParams({ conversationId: rt.convId, mode: rt.mode, sandbox: rt.sandbox, confirmFullAccess: rt.confirmFullAccess });
        this.workerAccount(resolved);
        if (w.retired) throw apiError('PROVIDER_CONFIG_CHANGED', '模型配置已改变，请按当前账户重新提交。');
      }
      this.hub.requireAccess({ conversationId: rt.convId });
      if (rt.cancelled) throw new Error('已取消');
      this.store.updateActiveJob(jobId, { phase: 'running_turn' });
      rt.submitted = true;
      rt.promptSentMono = Date.now();
      if (this.hub.protocolSilenceMs) {
        let probing = false;
        const silence = this.hub.protocolSilenceMs;
        probeTimer = setInterval(async () => {
          if (probing || rt.settled || rt.cancelled || Date.now() - (w.lastProtocolAt || rt.promptSentMono) < silence) return;
          probing = true;
          try {
            const state = await w.request('get_state', {}, this.hub.probeTimeoutMs);
            if (!rt.settled && ((rt.threadId && state.sessionId !== rt.threadId) || state.isStreaming === false)) {
              throw new Error('会话与正在等待的任务状态不一致。');
            }
          } catch (err) {
            if (!rt.settled && !rt.cancelled && rt.submitted) w.retire(apiError('PROTOCOL_LIVENESS_FAILED', 'StepCode 协议探测失败：' + err.message));
          } finally { probing = false; }
        }, Math.min(silence, 1000));
        probeTimer.unref();
      }
      const outcome = await w.prompt(prompt, (event) => this.event(rt, turn, event), async () => {
        rt.accepted = true;
        for (const entry of rt.queuedSteers.splice(0)) {
          const { text } = entry;
          if (rt.cancelled || rt.settled) {
            this.store.appendStep(jobId, 'steer', '任务已结束，未送达追加指令', text);
          } else {
            try {
              await w.steer(text);
              entry.state = 'delivered';
              this.store.appendStep(jobId, 'steer', '已送达追加指令', text);
            } catch (err) { this.store.appendStep(jobId, 'steer', '追加指令发送失败', err.message); }
          }
        }
      });
      rt.submitted = false;
      this.store.updateActiveJob(jobId, { phase: 'finalizing' });
      const postTimeout = rt.cancelled || outcome.failure ? 1000 : undefined;
      const [textResult, statsResult] = await Promise.allSettled([
        turn.finalText ? null : w.request('get_last_assistant_text', {}, postTimeout), w.request('get_session_stats', {}, postTimeout),
      ]);
      if (textResult.value?.text) this.store.setReply(jobId, textResult.value.text);
      const stats = statsResult.value || {};
      if (statsResult.status === 'rejected') this.store.appendStep(jobId, 'system', '会话统计暂不可用', statsResult.reason.message);
      if (stats.sessionFile) w.sessionFile = stats.sessionFile;
      await retryTransient(() => this.recordSession(rt, stats));
      tokenUsage = usageFrom(stats, turn.last?.usage, baselineStats, turn.usage, turn.costComplete ? turn.cost : null);
      if (outcome.failure || turn.last?.stopReason === 'error') {
        status = 'failed';
        error = outcome.failure?.message || turn.last?.errorMessage || 'StepCode 未能完成任务。';
      }
      if (turn.last?.stopReason === 'aborted') rt.cancelled = true;
    } catch (err) {
      status = rt.submitted && err.errorCode !== 'RPC_REJECTED' ? 'unknown_outcome' : 'failed';
      error = err.message;
      rt.worker?.close();
    } finally {
      clearInterval(timer);
      clearInterval(probeTimer);
      rt.finishing = true;
      if (rt.cancelTimer) clearTimeout(rt.cancelTimer);
      const diffs = await gitChanges(before, cwd, this.store.paths.jobsDir,
        (file) => this.store.appendFilePatch(jobId, file), this.store.archiveLimits.patches);
      if (rt.sandbox === 'read-only' && diffs.changedFiles.length) diffs.diffNote += ' 本次 worker 仅启用了只读工具。';
      if (rt.worker) this.hub.pool.release(rt.worker);
      const active = this.store.getJobTiming(jobId);
      const speed = rt.speedTracker.finish({ outputTokens: tokenUsage?.outputTokens, durationMs: active?.durationMs || 0 });
      await this.store.finishJob(jobId, {
        status: rt.cancelled ? 'cancelled' : status, error: rt.cancelled ? null : error,
        recovery: status === 'unknown_outcome' ? { threadId: rt.threadId || null, jobId, action: 'preview',
          message: '请查看最近线程消息与工作区差异，再决定是否重新提交。' } : null, tokenUsage, threadId: rt.threadId, ...diffs,
        speed, genDurationMs: Math.round(rt.speedTracker.genDurationMs),
        ttftMs: rt.ttftMs, cancelReason: rt.cancelReason,
      }, { retryWrites: true });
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
      this.store.beginMessage(id);
    }
    if (msg.type === 'message_update') {
      const ev = msg.assistantMessageEvent || {};
      if (ev.type === 'text_delta' && typeof ev.delta === 'string' && ev.delta) {
        turn.live = (turn.live + ev.delta.slice(-2048)).slice(-2048);
        this.store.appendLiveDelta(id, 'liveText', ev.delta);
        this.store.updateActiveJob(id, { phase: 'responding' });
        if (ev.delta.trim()) markTtft();
      }
      if (ev.type === 'thinking_delta' && ev.delta) {
        turn.thinking = (turn.thinking + ev.delta.slice(-2048)).slice(-2048);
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
      turn.last = { usage: msg.message.usage, stopReason: msg.message.stopReason, errorMessage: msg.message.errorMessage };
      const finalText = blockText(msg.message.content, 'text');
      if (finalText) this.store.setReply(id, finalText);
      turn.finalText = finalText.slice(-2048);
      const thinking = blockText(msg.message.content, 'thinking');
      turn.usage = accumulateUsage(turn.usage, msg.message.usage);
      const messageCost = reportedCost(msg.message.usage?.cost);
      if (messageCost == null) turn.costComplete = false;
      else turn.cost = (turn.cost ?? 0) + messageCost;
      const speed = rt.speedTracker.endMessage(msg.message.usage);
      const tokenUsage = usageFrom({}, turn.last?.usage, null, turn.usage, turn.costComplete ? turn.cost : null);
      this.store.updateActiveJob(id, {
        reasoningBuffer: (thinking || turn.thinking).slice(-16384),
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
    if (rt.cancelled || rt.settled || rt.finishing) return false;
    rt.cancelled = true;
    rt.cancelReason = ['manual', 'idle_timeout', 'max_runtime'].includes(reason) ? reason : 'manual';
    this.store.updateActiveJob(rt.jobId, { phase: 'cancelling', cancelReason: rt.cancelReason });
    if (!rt.submitted) { rt.controller?.abort(); rt.worker?.close(); return true; }
    if (rt.cancelTimer) clearTimeout(rt.cancelTimer);
    rt.cancelTimer = setTimeout(() => {
      if (!rt.settled) rt.worker?.close(new Error('终止任务超时。'));
    }, 3000);
    rt.cancelTimer.unref?.();
    try { await rt.worker.cancel(); }
    catch (err) { rt.worker?.close(err); }
    return true;
  }

  async wait(jobId, params = {}) {
    const { waitSec = 90, steer, cancel, requestId } = params;
    const caller = this.hub.requireAccess(params);
    const job = this.store.getJob(jobId, {});
    if (!job) throw apiError('JOB_NOT_FOUND', '找不到任务。', { jobId }, 404);
    if (caller.conversationId !== job.conversationId) throw apiError('CONVERSATION_MISMATCH', '任务属于其他对话。', { jobId }, 403);
    const rt = this.jobs.get(jobId);
    if (cancel === true) {
      const cancelAccepted = Boolean(rt && job.phase !== 'finalizing' && await this.cancel(rt));
      return { ...await this.waitResult(jobId, waitSec, params), cancelAccepted };
    }
    let deliveryState;
    if (typeof steer === 'string' && steer.trim()) {
      if (!rt || rt.cancelled || rt.settled || rt.finishing) deliveryState = 'job_ended';
      else if (requestId && rt.steerRequests.has(requestId)) deliveryState = 'duplicate';
      else {
        const text = this.hub.privacy.text(steer.trim());
        if (Buffer.byteLength(text) > 16384 || rt.queuedSteers.length >= 64 || rt.steerRequests.size >= 4096) {
          throw apiError('STEER_LIMIT', '追加指令达到当前任务上限。');
        }
        const entry = { text, state: 'queued_for_start' };
        if (requestId != null) {
          if (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 128) throw apiError('INVALID_REQUEST_ID', 'requestId 需要 1–128 个字符。');
          rt.steerRequests.add(requestId);
        }
        if (rt.accepted) {
          await rt.worker.steer(text);
          entry.state = 'delivered';
          this.store.appendStep(jobId, 'steer', '已送达追加指令', text);
        } else {
          rt.queuedSteers.push(entry);
          this.store.appendStep(jobId, 'steer', '等待任务受理后发送', text);
        }
        deliveryState = entry.state;
      }
    }
    return { ...await this.waitResult(jobId, waitSec, params), ...(deliveryState ? { deliveryState, requestId: requestId || null } : {}) };
  }

  async waitResult(id, seconds, options = {}) {
    const rt = this.jobs.get(id);
    const ms = waitMs(seconds, 90);
    if (rt && ms) {
      let timer;
      try { await Promise.race([rt.done, new Promise((done) => { timer = setTimeout(done, ms); timer.unref(); })]); }
      finally { clearTimeout(timer); }
    }
    const j = this.store.getJob(id, { includeFullOutput: options.includeFullOutput === true, includeDiff: options.includeDiff === true, combineDiff: false });
    if (!j) throw new Error('找不到任务。');
    const header = `[AGY-StepCode-Bridge | Job: ${id} | Status: ${j.status} | Model: ${j.model} | Effort: ${j.reasoningEffort} | Sandbox: ${j.sandbox} | Thread: ${j.threadId || 'none'}]`;
    const base = { header, jobId: id, status: j.status, phase: j.phase, cwd: j.cwd, model: j.model, reasoningEffort: j.reasoningEffort,
      selectionSource: j.selectionSource || null, autoSelected: j.autoSelected || null,
      sandbox: j.sandbox, threadId: j.threadId, ...(j.modelFullId ? { modelFullId: j.modelFullId } : {}),
      ttftMs: j.ttftMs ?? null, cancelReason: j.cancelReason || null,
      revision: j.revision, conversationId: j.conversationId, recentSteps: j.steps.slice(-8), durationSec: j.durationMs / 1000, speed: j.speed };
    if (j.status === 'running') return { ...base, elapsedSec: (Date.now() - j.startedMono) / 1000, idleSec: (Date.now() - j.lastActivityMono) / 1000,
      livePreview: j.liveText.slice(-1500), reasoningPreview: j.reasoningBuffer.slice(-1200), hint: '使用 stepcode_wait 继续等待、追加指令或取消任务。' };
    return { ...base, replyPreview: j.replyPreview, outputLength: j.outputLength, hasFullOutput: j.hasFullOutput, hasFullDiff: j.hasFullDiff,
      changedFiles: j.changedFiles || [], diffStat: j.diffStat, diffAttribution: j.diffAttribution, diffNote: j.diffNote,
      tokenUsage: j.tokenUsage, recovery: j.recovery, error: j.error, archiveError: j.archiveError,
      ...(options.includeFullOutput === true ? { response: j.responseText, responseTruncated: Boolean(j.logTruncated) } : {}),
      ...(options.includeDiff === true ? { fileDiffs: j.fileDiffs || [] } : {}) };
  }

  async manage(params = {}) {
    const { action = 'list', threadId, sessionKey, cwd, previewLimit = 5 } = params;
    const access = this.hub.requireAccess(params);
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
        await retryTransient(() => this.store.deleteThreadMeta(tid));
        return { closed: true, threadId: tid };
      }
      if (!meta.sessionFile || !existsSync(meta.sessionFile)) {
        throw new Error('原会话文件已丢失，请新建会话或清除旧线程绑定');
      }
      const { provider, id: modelId } = modelRef(meta.modelFullId || meta.model, this.hub.local.config.defaultProvider);
      const account = action === 'compact' ? this.workerAccount({ provider, modelId }) : { provider };
      w = await this.hub.pool.acquire(cwd || meta.cwd, 'read-only', null, account);
      await w.prepareSession(meta);
      this.hub.requireAccess({ conversationId: cid });
      if (action === 'read' || action === 'preview') {
        const messages = (await w.request('get_messages')).messages || [];
        const limit = Math.max(1, Math.min(100, Math.trunc(Number(previewLimit)) || 5));
        return { threadId: tid, thread: this.store.getThreads()[tid], totalMessages: messages.length,
          messages: action === 'preview' ? messages.slice(-limit) : messages };
      }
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
