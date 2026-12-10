/**
 * @fileoverview Persistent local storage for settings, full job records (no truncation), history index, and sessions.
 */

import { StringDecoder } from 'node:string_decoder';
import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, openSync, readSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AGENT_AUTO,
  AUTO_MAX_REASONING_EFFORTS,
  DEFAULT_AUTO_MAX_REASONING_EFFORT,
  apiError, canonicalSandbox, retryTransient, writeTextAtomic,
  ensureDirSync,
  getBridgePaths,
  getConversationStoragePaths,
  getWorkspaceMatches,
  normalizeWindowsPath,
  readJsonSafeSync,
  REASONING_EFFORTS,
  writeJsonAtomicSync,
  writeTextAtomicSync,
} from './paths.mjs';

export const HISTORY_SEARCH_SCOPE = Object.freeze(['preview', 'path', 'jobId', 'threadId']);
const MAX_CONVERSATIONS = 300;
const MAX_STEP_EVENTS = 160;
const MAX_LIVE_BUFFER_CHARS = 16_384;
const MAX_FINAL_REPLY_CHARS = 512 * 1024;
const MAX_STEP_DETAIL_CHARS = 2048;
const SETTINGS_SCHEMA_VERSION = 4;
const UNASSIGNED = '__unassigned__';
const ARCHIVING_SUFFIX = '.json.pending';
const SPEED_IDLE_MS = 3000;

function roundSpeed(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(Math.max(0, n) * 10) / 10 : 0;
}

function emptySpeed() {
  return { liveTokPerSec: 0, avgTokPerSec: 0, peakTokPerSec: 0 };
}

function normalizeSpeed(value) {
  return {
    liveTokPerSec: roundSpeed(value?.liveTokPerSec),
    avgTokPerSec: roundSpeed(value?.avgTokPerSec),
    peakTokPerSec: roundSpeed(value?.peakTokPerSec),
  };
}

function jobSpeed(job, now = Date.now()) {
  const speed = normalizeSpeed(job?.speed);
  if (job?.status !== 'running' || !Number(job?.lastStreamMono) || now - Number(job.lastStreamMono) > SPEED_IDLE_MS) {
    speed.liveTokPerSec = 0;
  }
  return speed;
}

const SELECTION_SOURCES = new Set(['agent_auto', 'user_forced', 'ui_lock', 'merged']);

function normalizeSelectionSource(value) {
  return SELECTION_SOURCES.has(value) ? value : null;
}

function normalizeAutoSelected(value) {
  if (!value || typeof value !== 'object') return null;
  const selected = { model: Boolean(value.model), effort: Boolean(value.effort) };
  const cappedFrom = optionalString(value.cappedFrom);
  if (cappedFrom) selected.cappedFrom = cappedFrom;
  return selected;
}

export const DEFAULT_SETTINGS = Object.freeze({
  settingsVersion: SETTINGS_SCHEMA_VERSION,
  defaultModel: null,
  defaultReasoningEffort: null,
  autoMaxReasoningEffort: DEFAULT_AUTO_MAX_REASONING_EFFORT,
  defaultSandbox: 'read-only',
  legacySandboxNeedsConfirm: false,
  defaultUiLockOverride: true,
  costApiUrl: '',
  costApiProvider: null,
  providerCostUrls: {},
  syncToConfigToml: false,
  capsuleDockMode: 'dual', // 'dual' | 'topbar' | 'composer' | 'sidebar'
  uiTheme: 'auto', // 'auto' | 'light' | 'dark'
  defaultStepCodeEnabled: false,
  enableWindowOverlay: true,
  language: 'auto', // 'auto' | 'zh-CN' | 'en-US'
  defaultWaitSec: 90,
  idleTimeoutSec: 0, // 0 = disabled (no idle timeout)
  maxRuntimeSec: 0, // 0 = unlimited total runtime
});

function optionalString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function assignedConversationId(value) {
  const cid = optionalString(value);
  return cid === UNASSIGNED ? null : cid;
}

export function normalizeSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const effort = src.defaultReasoningEffort ?? src.reasoningEffort;
  const sandbox = src.defaultSandbox ?? src.sandbox;
  const capsuleDockMode = ['dual', 'topbar', 'composer', 'sidebar'].includes(src.capsuleDockMode)
    ? src.capsuleDockMode
    : DEFAULT_SETTINGS.capsuleDockMode;
  const uiTheme = ['auto', 'light', 'dark'].includes(src.uiTheme)
    ? src.uiTheme
    : DEFAULT_SETTINGS.uiTheme;
  const language = ['auto', 'zh-CN', 'en-US'].includes(src.language) ? src.language : 'auto';
  const defaultWaitSec = clampInt(src.defaultWaitSec, 10, 120, DEFAULT_SETTINGS.defaultWaitSec);
  const isLegacySchema = Number(src.settingsVersion || 1) < 2;
  const rawIdle = isLegacySchema && src.idleTimeoutSec === 300 ? DEFAULT_SETTINGS.idleTimeoutSec : src.idleTimeoutSec;
  const rawMax = isLegacySchema && src.maxRuntimeSec === 1800 ? DEFAULT_SETTINGS.maxRuntimeSec : src.maxRuntimeSec;
  const idleTimeoutSec = normalizeOptionalTimeoutSec(rawIdle, 30, 86400, DEFAULT_SETTINGS.idleTimeoutSec);
  const maxRuntimeSec = normalizeOptionalTimeoutSec(rawMax, 60, 86400, DEFAULT_SETTINGS.maxRuntimeSec);

  return {
    settingsVersion: SETTINGS_SCHEMA_VERSION,
    defaultModel: optionalString(src.defaultModel ?? src.model),
    defaultReasoningEffort: REASONING_EFFORTS.includes(effort) || effort === AGENT_AUTO ? effort : null,
    autoMaxReasoningEffort: AUTO_MAX_REASONING_EFFORTS.includes(src.autoMaxReasoningEffort)
      ? src.autoMaxReasoningEffort
      : DEFAULT_AUTO_MAX_REASONING_EFFORT,
    defaultSandbox: canonicalSandbox(sandbox) || DEFAULT_SETTINGS.defaultSandbox,
    legacySandboxNeedsConfirm: sandbox === 'workspace-write' || src.legacySandboxNeedsConfirm === true,
    defaultUiLockOverride: src.defaultUiLockOverride !== undefined ? Boolean(src.defaultUiLockOverride) : src.uiLockOverride !== false,
    costApiUrl: optionalString(src.costApiUrl) || '',
    costApiProvider: optionalString(src.costApiProvider),
    providerCostUrls: Object.fromEntries(Object.entries(src.providerCostUrls || {}).filter(([, url]) => typeof url === 'string')),
    syncToConfigToml: Boolean(src.syncToConfigToml),
    capsuleDockMode,
    uiTheme,
    defaultStepCodeEnabled: Boolean(src.defaultStepCodeEnabled),
    enableWindowOverlay: src.enableWindowOverlay !== false && capsuleDockMode !== 'sidebar',
    language,
    defaultWaitSec,
    idleTimeoutSec,
    maxRuntimeSec,
  };
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function normalizeOptionalTimeoutSec(val, minPositive, maxPositive, fallback) {
  if (val === undefined || val === null || val === '') return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  if (n <= 0) return 0;
  return Math.max(minPositive, Math.min(maxPositive, Math.round(n)));
}

function timestamp(value) {
  return new Date(value ?? 0).getTime() || 0;
}

function historyTime(row) {
  return timestamp(row.finishedAt || row.updatedAt || row.createdAt);
}

function recordedPolicy(row) {
  if (!row?.sandbox || canonicalSandbox(row.sandbox) === row.sandbox) return row;
  return { ...row, sandbox: canonicalSandbox(row.sandbox),
    ...(row.sandbox === 'workspace-write' ? { legacySandboxNeedsConfirm: true } : {}) };
}

function readHistoryFile(file) {
  if (!existsSync(file)) return [];
  const rows = new Map();
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line) continue;
    try {
      const row = JSON.parse(line);
      if (row?.jobId) rows.set(row.jobId, recordedPolicy(row));
    } catch {
      // A truncated line in a legacy index must not hide the other jobs.
    }
  }
  return [...rows.values()];
}

function* archiveRecords(file) {
  const fd = openSync(file, 'r');
  const decoder = new StringDecoder('utf8'), chunk = Buffer.allocUnsafe(64 * 1024);
  let tail = '';
  try {
    let length;
    while ((length = readSync(fd, chunk, 0, chunk.length, null)) > 0) {
      tail += decoder.write(chunk.subarray(0, length));
      let start = 0, end;
      while ((end = tail.indexOf('\n', start)) !== -1) {
        if (end > start) yield JSON.parse(tail.slice(start, end));
        start = end + 1;
      }
      tail = tail.slice(start);
    }
    // A crash may leave the final append incomplete. Only newline-terminated records commit.
  } finally { closeSync(fd); }
}

function stepSummary({ bodyOffset, detail, command, ...step }) {
  return { ...step, hasDetail: Boolean(detail || command || step.hasDetail) };
}

function historyFilter(search, model) {
  const q = String(search || '').trim().toLowerCase();
  const wanted = String(model || '').trim();
  const modelMatches = (row) => {
    if (!wanted) return true;
    const value = optionalString(row.model);
    const fullId = optionalString(row.modelFullId) || (value?.includes('/') ? value : null);
    if (wanted.includes('/')) return fullId === wanted;
    return fullId ? fullId.slice(fullId.indexOf('/') + 1) === wanted : value === wanted;
  };
  return (row) => modelMatches(row) && (!q ||
    [row.promptPreview, row.responsePreview, row.cwd, row.model, row.modelFullId, row.jobId, row.threadId]
      .join('\n').toLowerCase().includes(q));
}

function historyPage(rows, limit, state) {
  return rows.slice(0, limit).map((row) => ({ ...row, conversationTitle: row.conversationTitle || state?.title || '' }));
}

export function mergeConversationHistory(groups, limit) {
  return groups.flatMap((group) => group.history)
    .sort((a, b) => historyTime(b) - historyTime(a))
    .slice(0, limit);
}

export class BridgeStore {
  constructor(dataDir, clean = (v) => v, options = {}) {
    this.stateVersion = 1;
    this.persistenceHealth = { lastSavedAt: null, lastError: null, lastErrorCode: null, writeFailureCount: 0 };
    this._checkpointWrites = new Map();
    this._conversationIndex = new Map();
    const budget = (n, fallback) => Number.isFinite(Number(n)) ? Math.max(0, Math.floor(n)) : fallback;
    this.archiveLimits = { log: budget(options.maxJobLogBytes, 8 << 20), patches: budget(options.maxJobPatchBytes, 2 << 20) };
    this.globalLimits = { log: budget(options.maxTotalLogBytes, 256 << 20), patches: budget(options.maxTotalPatchBytes, 64 << 20) };
    this.archiveBytes = { log: 0, patches: 0 };
    this.clean = clean;
    this.paths = getBridgePaths(dataDir);
    ensureDirSync(this.paths.dataDir);
    ensureDirSync(this.paths.jobsDir);
    ensureDirSync(this.paths.clientsDir);
    ensureDirSync(this.paths.conversationsDir);
    this.versionFile = join(this.paths.dataDir, 'state-version.json');
    this.stateVersion = Math.max(Date.now(), Number(readJsonSafeSync(this.versionFile)?.reservedThrough) || 0);
    this.reserveVersions();
    const rawSettings = readJsonSafeSync(this.paths.settingsFile, {});
    this._settings = normalizeSettings(rawSettings);
    this._threads = readJsonSafeSync(this.paths.threadsFile, {});
    if (!this._threads || typeof this._threads !== 'object') {
      this._threads = {};
    }
    this._threads = Object.assign(Object.create(null), this._threads);
    this._conversations = new Map();
    this._historyFiles = new Map();
    this._checkUnassigned = true;
    this._seenPanelEvents = new Set();
    this._lastPanelEventScan = -Infinity;
    this._activeJobs = new Map();
    this._outputHashes = new Map();
    this._recentFinishedFallback = new Map();
    this._lastPersistAt = new Map();
    const upgrading = Number(rawSettings?.settingsVersion || 1) < SETTINGS_SCHEMA_VERSION;
    const marker = join(this.paths.conversationsDir, '.migrated-v3');
    const migrate = !existsSync(marker);
    if (upgrading || migrate) this._migrateConversationStates(rawSettings, upgrading);
    const saved = this._conversationDirs().map((dir) => readJsonSafeSync(join(dir, 'state.json')))
      .filter((s) => s?.conversationId).sort((a, b) => a.updatedAt - b.updatedAt);
    for (const state of saved) this._conversationIndex.set(state.conversationId, { conversationId: state.conversationId, workspacePath: state.workspacePath || '' });
    for (const name of readdirSync(this.paths.jobsDir)) {
      const kind = name.endsWith('.log.jsonl') ? 'log' : name.endsWith('.patches.jsonl') ? 'patches' : null;
      if (kind) this.archiveBytes[kind] += statSync(join(this.paths.jobsDir, name)).size;
    }
    this._conversations = new Map(saved.slice(-MAX_CONVERSATIONS).map((s) => [s.conversationId, s]));
    this.syncPanelEventsMeta();
    if (migrate) {
      this._distributeHistory(readHistoryFile(this.paths.historyIndexFile), { migrating: true });
      writeTextAtomicSync(marker, '3\n');
    }
    if (upgrading) writeJsonAtomicSync(this.paths.settingsFile, this._settings);
    const historyMarker = join(this.paths.conversationsDir, '.history-v4');
    const recoverHistory = !existsSync(historyMarker);
    this._reconcileOrphanedJobsOnBoot(recoverHistory);
    if (recoverHistory) writeTextAtomicSync(historyMarker, '4\n');
  }

  reserveVersions() {
    const reservedThrough = this.stateVersion + 1048576;
    writeJsonAtomicSync(this.versionFile, { reservedThrough });
    this.versionLimit = reservedThrough;
  }

  changed() {
    if (this.stateVersion >= this.versionLimit) this.reserveVersions();
    return ++this.stateVersion;
  }

  _writeFailed(err) {
    Object.assign(this.persistenceHealth, { lastError: this.clean(err.message), lastErrorCode: err.code || 'WRITE_FAILED',
      writeFailureCount: this.persistenceHealth.writeFailureCount + 1 });
    this.changed();
  }

  _saved() { this.persistenceHealth.lastSavedAt = new Date().toISOString(); }

  _write(file, value, options) {
    try { writeJsonAtomicSync(file, value, options); this._saved(); }
    catch (err) { this._writeFailed(err); throw err; }
  }

  workspaceMatches(cwd) {
    this.syncPanelEventsMeta();
    return getWorkspaceMatches(cwd, this._conversationIndex.values());
  }

  hasRecordedConversation(cid) {
    if (!assignedConversationId(cid)) return false;
    const paths = this._pathsFor(cid);
    return this._conversationIndex.has(cid) || existsSync(paths.stateFile) || existsSync(paths.historyFile);
  }

  saveStateNow(cid, patch, options) {
    if (!assignedConversationId(cid)) throw apiError('CONVERSATION_REQUIRED', '需要已分配的 conversationId。', { conversationId: cid });
    return this.updateConversationState(cid, patch, Date.now(), options);
  }

  _conversationDirs() {
    return readdirSync(this.paths.conversationsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory()).map((entry) => join(this.paths.conversationsDir, entry.name));
  }

  _pathsFor(cid) {
    return getConversationStoragePaths(this.paths.dataDir, cid);
  }

  _readHistory(file) {
    const stat = statSync(file, { throwIfNoEntry: false });
    if (!stat) {
      this._historyFiles.delete(file);
      return [];
    }
    const stamp = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    const cached = this._historyFiles.get(file);
    if (cached?.stamp === stamp) return cached.rows;
    const rows = readHistoryFile(file);
    if (stat.size <= 512 * 1024) this._historyFiles.set(file, { stamp, rows });
    if (this._historyFiles.size > 24) this._historyFiles.delete(this._historyFiles.keys().next().value);
    return rows;
  }

  _writeHistory(file, rows) {
    const unique = new Map(rows.map((row) => [row.jobId, row]));
    const kept = [...unique.values()].sort((a, b) => historyTime(a) - historyTime(b));
    writeTextAtomicSync(file, kept.map((row) => JSON.stringify(this.clean(row)) + '\n').join(''));
    this._historyFiles.delete(file);
  }

  _migrateConversationStates(raw, upgrading) {
    const metadata = readJsonSafeSync(this.paths.conversationsFile, {}) || {};
    const permissions = raw?.conversationPermissions || {};
    for (const cid of new Set([...Object.keys(metadata), ...Object.keys(permissions)])) {
      if (this.getConversationState(cid)) continue;
      const meta = Object.hasOwn(metadata, cid) ? metadata[cid] : {};
      const perm = Object.hasOwn(permissions, cid) ? permissions[cid] : null;
      const enabled = typeof perm === 'boolean' ? perm : perm?.enabled;
      const patch = { ...meta, enabled };
      if (upgrading && enabled === true) {
        Object.assign(patch, { model: raw.model, reasoningEffort: raw.reasoningEffort, sandbox: raw.sandbox });
      }
      const times = [meta?.updatedAt, perm?.updatedAt].filter((t) => t != null).map(timestamp);
      this.updateConversationState(cid, patch, times.length ? Math.max(...times) : Date.now());
    }
  }

  _reconcileOrphanedJobsOnBoot(recoverHistory) {
    const recovered = new Map();
    const files = readdirSync(this.paths.jobsDir);
    for (const name of files.filter((f) => f.endsWith(ARCHIVING_SUFFIX))) {
      const staged = readJsonSafeSync(join(this.paths.jobsDir, name));
      if (staged?.jobId) this._rememberRecentFinished(this._archiveJob(staged));
    }
    for (const name of files.filter((f) => f.endsWith('.json'))) {
      let rec = readJsonSafeSync(join(this.paths.jobsDir, name));
      const cp = join(this.paths.jobsDir, name + '.checkpoint');
      if (rec?.status === 'running') {
        const checkpoint = readJsonSafeSync(cp);
        if (checkpoint?.jobId === rec.jobId) rec = checkpoint;
        rec.jobId ||= name.slice(0, -5);
        rec.status = 'unknown_outcome';
        rec.revision = (rec.revision || 0) + 1;
        rec.diffAttribution = 'unattributable';
        rec.diffNote = 'Hub 重启，缺少结束时的工作区快照。';
        rec.recovery = { threadId: rec.threadId, action: 'preview', message: '请检查线程和工作区后决定是否重试。' };
        rec.finishedAt = new Date().toISOString();
        rec.error = 'Bridge daemon restarted while job was in progress.';
        rec.phase = rec.status;
        rec.updatedAt = rec.finishedAt;
        this._rememberRecentFinished(this._archiveJob(rec));
      } else if (rec?.jobId && rec.finishedAt) {
        const cid = assignedConversationId(rec.conversationId);
        if (cid && !this._conversationIndex.has(cid)) this.upsertConversationMeta(cid, { title: rec.conversationTitle, workspacePath: rec.cwd });
        const summary = this._summarizeJob(rec);
        this._rememberRecentFinished(summary);
        // v1 kept only the latest 200 index rows even when the job archives survived.
        if (recoverHistory) {
          const paths = this._pathsFor(cid);
          let known = recovered.get(paths.historyFile);
          if (!known) { known = new Set(this._readHistory(paths.historyFile).map((row) => row.jobId)); recovered.set(paths.historyFile, known); }
          if (!known.has(rec.jobId)) {
            ensureDirSync(paths.dir);
            appendFileSync(paths.historyFile, '\n' + JSON.stringify(this.clean(summary)) + '\n', { mode: 0o600 });
            this._historyFiles.delete(paths.historyFile);
            known.add(rec.jobId);
          }
        }
      }
      if (existsSync(cp)) rmSync(cp, { force: true });
    }
  }

  getSettings() {
    return {
      ...this._settings,
      model: this._settings.defaultModel,
      reasoningEffort: this._settings.defaultReasoningEffort,
      sandbox: this._settings.defaultSandbox,
      uiLockOverride: this._settings.defaultUiLockOverride,
      stepcodeEnabled: this._settings.defaultStepCodeEnabled,
    };
  }

  updateSettings(patch = {}) {
    const defaults = { ...patch };
    for (const [alias, key] of Object.entries({
      model: 'defaultModel', reasoningEffort: 'defaultReasoningEffort',
      sandbox: 'defaultSandbox', uiLockOverride: 'defaultUiLockOverride',
    })) {
      if (Object.hasOwn(defaults, alias) && !Object.hasOwn(defaults, key)) defaults[key] = defaults[alias];
      delete defaults[alias];
    }
    delete defaults.legacySandboxNeedsConfirm;
    if (Object.hasOwn(defaults, 'defaultSandbox')) {
      const tier = canonicalSandbox(defaults.defaultSandbox);
      if (!tier) throw apiError('INVALID_SANDBOX', '请选择 read-only 或 full-access。');
      defaults.defaultSandbox = tier;
      defaults.legacySandboxNeedsConfirm = false;
    }
    const merged = normalizeSettings({ ...this._settings, ...defaults });
    this._write(this.paths.settingsFile, merged);
    this.changed();
    this._settings = merged;
    return this.getSettings();
  }

  setConversationPermission(conversationId, enabled) {
    return this.updateConversationState(conversationId, { enabled });
  }

  getConversationState(conversationId) {
    const cid = assignedConversationId(conversationId);
    if (!cid) return null;
    const state = this._conversations.get(cid) || readJsonSafeSync(this._pathsFor(cid).stateFile);
    if (state?.conversationId !== cid) return null;
    this._conversations.delete(cid);
    this._conversations.set(cid, state);
    if (this._conversations.size > MAX_CONVERSATIONS) this._conversations.delete(this._conversations.keys().next().value);
    return { ...state,
      sandbox: state.sandbox === 'workspace-write' ? 'read-only' : canonicalSandbox(state.sandbox),
      legacySandboxNeedsConfirm: state.sandbox === 'workspace-write' || state.legacySandboxNeedsConfirm === true };
  }

  updateConversationState(conversationId, patch = {}, now = Date.now(), { createOnly = false } = {}) {
    const cid = assignedConversationId(conversationId);
    if (!cid) return null;
    const conflict = () => apiError('CONVERSATION_ALREADY_EXISTS', '此对话已有持久记录，草稿预授权仍然保留。', { conversationId: cid }, 409);
    if (createOnly && this.hasRecordedConversation(cid)) throw conflict();
    const prev = this.getConversationState(cid);
    const workspacePath = normalizeWindowsPath(patch?.workspacePath) || prev?.workspacePath || '';
    const sameWorkspace = !prev?.workspacePath || workspacePath === prev.workspacePath;
    const workspaceName = String(patch?.workspaceName || '').trim()
      || (sameWorkspace && prev?.workspaceName) || basename(workspacePath);
    const state = {
      conversationId: cid, enabled: null, initialEnabled: this._settings.defaultStepCodeEnabled, model: null, reasoningEffort: null, autoMaxReasoningEffort: null, sandbox: null, capsuleHidden: null,
      uiLockOverride: null, lastThreadId: null, createdAt: now, updatedAt: now,
      ...prev, title: optionalString(patch.title) || prev?.title || '', workspacePath, workspaceName,
    };
    for (const key of ['enabled', 'uiLockOverride', 'capsuleHidden']) {
      if (patch[key] === null || typeof patch[key] === 'boolean') state[key] = patch[key];
    }
    for (const key of ['model', 'lastThreadId']) {
      if (patch[key] !== undefined) state[key] = optionalString(patch[key]);
    }
    if (patch.reasoningEffort !== undefined) state.reasoningEffort = REASONING_EFFORTS.includes(patch.reasoningEffort) || patch.reasoningEffort === AGENT_AUTO ? patch.reasoningEffort : null;
    if (patch.autoMaxReasoningEffort !== undefined) {
      state.autoMaxReasoningEffort = AUTO_MAX_REASONING_EFFORTS.includes(patch.autoMaxReasoningEffort) ? patch.autoMaxReasoningEffort : null;
    }
    if (patch.sandbox !== undefined) {
      state.sandbox = patch.sandbox === 'workspace-write' ? 'read-only' : canonicalSandbox(patch.sandbox);
      state.legacySandboxNeedsConfirm = patch.sandbox === 'workspace-write';
      if (patch.sandbox != null && state.sandbox === null) throw apiError('INVALID_SANDBOX', '请选择 read-only 或 full-access。');
    }
    if (prev && Object.keys(state).every((key) => state[key] === prev[key])) return prev;
    state.updatedAt = prev ? Math.max(now, timestamp(prev.updatedAt) + 1) : now;
    try { this._write(this._pathsFor(cid).stateFile, this.clean(state), { createOnly }); }
    catch (err) { if (createOnly && err.code === 'EEXIST') throw conflict(); throw err; }
    this._conversationIndex.set(cid, { conversationId: cid, workspacePath });
    this.changed();
    this._conversations.delete(cid);
    this._conversations.set(cid, state);
    if (this._conversations.size > MAX_CONVERSATIONS) this._conversations.delete(this._conversations.keys().next().value);
    if (workspacePath !== (prev?.workspacePath || '') || workspaceName !== (prev?.workspaceName || '')) this._checkUnassigned = true;
    return { ...state };
  }

  upsertConversationMeta(conversationId, { title, workspacePath, workspaceName } = {}) {
    return this.updateConversationState(conversationId, { title, workspacePath, workspaceName });
  }

  getConversationMeta(conversationId) {
    this.syncPanelEventsMeta();
    return this.getConversationState(conversationId);
  }

  getAllConversationStates() {
    this.syncPanelEventsMeta();
    return Object.fromEntries(Array.from([...this._conversations.keys()], (cid) => [cid, this.getConversationState(cid)]));
  }

  getConversations() {
    return this.getAllConversationStates();
  }

  syncPanelEventsMeta() {
    const now = Date.now();
    if (now - this._lastPanelEventScan < 5000) return;
    this._lastPanelEventScan = now;
    const dir = join(this.paths.dataDir, 'panel', 'events');
    try {
      for (const name of readdirSync(dir)) {
        if (!name.endsWith('.json') || this._seenPanelEvents.has(name)) continue;
        const event = readJsonSafeSync(join(dir, name));
        if (!event) continue;
        try {
          const conversation = event.payload?.conversationMetadata;
          const metadata = conversation?.metadata;
          const cid = metadata?.rootConversationId || metadata?.conversationId
            || conversation?.conversationId || event.payload?.conversationId || event.conversationId;
          const uri = metadata?.workspaces?.[0]?.workspaceFolderAbsoluteUri;
          if (cid && uri) this.upsertConversationMeta(cid, { workspacePath: fileURLToPath(uri) });
          this._seenPanelEvents.add(name);
          if (this._seenPanelEvents.size > 500) this._seenPanelEvents.delete(this._seenPanelEvents.values().next().value);
        } catch {
          // A malformed workspace URI or a transient write failure only affects this event.
        }
      }
    } catch {
      // The Sidecar creates the events directory on demand.
    }
  }

  getThreads() {
    return Object.fromEntries(Object.entries(this._threads).map(([id, row]) => [id, recordedPolicy(row)]));
  }

  saveThreadMeta(threadId, meta) {
    if (!threadId) return;
    const prev = this._threads[threadId] || {};
    const next = { ...this._threads, [threadId]: {
      ...prev,
      ...meta,
      threadId,
      cwd: meta?.cwd ? normalizeWindowsPath(meta.cwd) : prev.cwd,
      updatedAt: new Date().toISOString(),
    } };
    this._write(this.paths.threadsFile, this.clean(next));
    this._threads = Object.assign(Object.create(null), next);
    this.changed();
  }

  deleteThreadMeta(threadId) {
    if (!threadId || !this._threads[threadId]) return;
    const next = { ...this._threads };
    delete next[threadId];
    this._write(this.paths.threadsFile, this.clean(next));
    this._threads = Object.assign(Object.create(null), next);
    this.changed();
  }

  createJob({
    jobId,
    mode = 'code',
    prompt,
    cwd,
    model,
    modelFullId = null,
    reasoningEffort,
    selectionSource = null,
    autoSelected = null,
    sandbox,
    threadId = null,
    sessionKey = null,
    conversationId = null,
    conversationTitle = '',
    files = [],
    readableRoots = [],
  }) {
    const cid = assignedConversationId(conversationId);
    if (cid) this.upsertConversationMeta(cid, { title: conversationTitle,
      workspacePath: this.getConversationState(cid)?.workspacePath || cwd });
    const now = new Date().toISOString();
    const job = {
      revision: this.changed(), stepCount: 0, outputLength: 0, replyPreview: '', archiveUsage: { log: 0, patches: 0 },
      jobId,
      mode,
      status: 'running',
      phase: 'starting',
      createdAt: now,
      updatedAt: now,
      startedMono: Date.now(),
      lastActivityMono: Date.now(),
      finishedAt: null,
      durationMs: 0,
      ttftMs: null,
      cancelReason: null,
      model: model || null,
      ...(modelFullId ? { modelFullId } : {}),
      reasoningEffort: reasoningEffort || null,
      selectionSource: normalizeSelectionSource(selectionSource),
      autoSelected: normalizeAutoSelected(autoSelected),
      sandbox: canonicalSandbox(sandbox) || 'read-only',
      cwd: cwd ? normalizeWindowsPath(cwd) : '',
      threadId,
      sessionKey,
      conversationId: cid,
      conversationTitle: String(conversationTitle || ''),
      prompt: String(prompt || ''),
      files: Array.isArray(files) ? files : [],
      readableRoots: Array.isArray(readableRoots) ? readableRoots : [],
      steps: [],
      reasoningBuffer: '',
      liveText: '',
      responseText: '',
      plan: null,
      diffStat: '',
      diffText: '',
      changedFiles: [],
      fileDiffs: [],
      tokenUsage: null,
      speed: emptySpeed(),
      genDurationMs: 0,
      lastStreamMono: 0,
      error: null,
    };
    this._activeJobs.set(jobId, job);
    try { this._persistJobFile(job); } catch (err) { this._activeJobs.delete(jobId); throw err; }
    return this._cloneJob(job);
  }

  getJobTiming(jobId) {
    const job = this._activeJobs.get(jobId);
    return job && { startedMono: job.startedMono, lastActivityMono: job.lastActivityMono, durationMs: Date.now() - job.startedMono };
  }

  getActiveJob(jobId) {
    const j = this._activeJobs.get(jobId);
    if (!j) return null;
    const job = this._cloneJob(j);
    job.durationMs = Date.now() - j.startedMono;
    job.speed = jobSpeed(j);
    return job;
  }

  _record(jobId) {
    if (!jobId || sanitizeJobId(jobId) !== jobId) return null;
    const active = this._activeJobs.get(jobId);
    if (active) return active;
    const fallback = this._recentFinishedFallback.get(jobId);
    if (fallback?.archiveError) return fallback;
    return readJsonSafeSync(join(this.paths.jobsDir, jobId + '.json')) || fallback || null;
  }

  getJob(jobId, options = { includeFullOutput: true, includeDiff: true, includeSteps: 'full' }) {
    const cached = this._recentFinishedFallback.get(jobId);
    if (cached && options.stepIndex == null && String(options.sinceRevision) === String(cached.revision)) {
      return { unchanged: true, revision: cached.revision };
    }
    const record = recordedPolicy(this._record(jobId));
    if (!record) return null;
    const revision = record.revision || timestamp(record.updatedAt) || 1;
    if (String(options.sinceRevision) === String(revision) && options.stepIndex == null) return { unchanged: true, revision };
    const fullSteps = options.includeSteps === 'full';
    const index = options.stepIndex == null ? null : Number(options.stepIndex);
    if (index != null && (!Number.isSafeInteger(index) || index < 0)) throw apiError('INVALID_STEP_INDEX', 'stepIndex 需要非负整数。');
    let steps = (record.steps || []).map((s, i) => ({ ...s, index: s.index ?? i }));
    let reply = record.responseText || record.liveText || record.replyPreview || record.responsePreview || '';
    const logFile = join(this.paths.jobsDir, jobId + '.log.jsonl');
    const cachedStep = index != null && steps.find((s) => s.index === index);
    if (Array.isArray(cachedStep?.bodyOffset) && cachedStep.bodyOffset.every((n) => Number.isSafeInteger(n) && n >= 0) &&
      cachedStep.bodyOffset[1] <= 32 * 1024 * 1024 && existsSync(logFile)) {
      const [offset, bytes] = cachedStep.bodyOffset;
      const fd = openSync(logFile, 'r');
      try {
        const buffer = Buffer.alloc(bytes);
        let used = 0;
        while (used < bytes) {
          const n = readSync(fd, buffer, used, bytes - used, offset + used);
          if (!n) break;
          used += n;
        }
        const body = JSON.parse(buffer.toString('utf8', 0, used));
        if (body.type === 'step' && body.step?.index === index) return { revision, stepIndex: index, step: body.step };
      } finally { closeSync(fd); }
    }
    const earlierSteps = record.stepCount > steps.length && options.includeSteps !== undefined;
    if ((fullSteps || earlierSteps || index != null || options.includeFullOutput) && existsSync(logFile)) {
      const bodies = new Map();
      let parts = [];
      for (const event of archiveRecords(logFile)) {
        if ((fullSteps || earlierSteps || index != null) && event.type === 'step' && (index == null || index === event.step.index)) {
          bodies.set(event.step.index, fullSteps || index != null ? event.step : stepSummary(event.step));
        }
        if (!options.includeFullOutput) continue;
        if (event.type === 'start') parts = [];
        if (event.type === 'text') parts.push(event.text);
        if (event.type === 'reply') parts = [event.text];
      }
      if (parts.length && !(record.replyPreserved && record.responseText && record.responseText.length > parts.join('').length)) {
        reply = parts.join('');
      }
      if (bodies.size) {
        const merged = new Map(steps.map((s) => [s.index, s]));
        for (const [i, body] of bodies) merged.set(i, body);
        steps = [...merged.values()].sort((a, b) => a.index - b.index);
      }
    }
    if (index != null) {
      const step = steps.find((s) => s.index === index);
      if (!step) throw apiError('STEP_NOT_FOUND', '找不到该步骤。', { stepIndex: index }, 404);
      const { bodyOffset, ...body } = step;
      return { revision, stepIndex: index, step: body };
    }
    steps = steps.map(({ bodyOffset, ...body }) => body);
    if (!fullSteps) steps = steps.map(stepSummary);
    let fileDiffs = [], diffText = '';
    if (options.includeDiff) {
      fileDiffs = record.fileDiffs || [];
      const file = join(this.paths.jobsDir, jobId + '.patches.jsonl');
      if (existsSync(file)) fileDiffs = [...archiveRecords(file)];
      if (options.combineDiff !== false) diffText = record.diffText || fileDiffs.map((f) => f.patch).join('');
    }
    const preview = record.replyPreview || record.responsePreview || reply.slice(0, 500);
    return this._enrichJobConversation({ ...record, revision, steps, fileDiffs, diffText,
      replyPreview: preview, outputLength: record.outputLength ?? reply.length,
      hasFullOutput: Boolean(record.outputLength || reply) && (!record.logTruncated || Boolean(record.replyPreserved)),
      hasFullDiff: Boolean(record.fileDiffCount || record.fileDiffs?.length || record.diffText) && !record.patchesTruncated,
      prompt: options.includeFullOutput ? record.prompt : (record.prompt || record.promptPreview || '').slice(0, 500),
      responseText: options.includeFullOutput ? reply : preview,
      liveText: (record.liveText || preview).slice(-1500), reasoningBuffer: (record.reasoningBuffer || '').slice(-1200),
      speed: jobSpeed(record), durationMs: record.status === 'running' ? Date.now() - record.startedMono : record.durationMs });
  }

  _appendArchive(job, kind, item) {
    const data = this.clean(item);
    if (data.step) delete data.step.bodyOffset;
    const used = job.archiveUsage[kind];
    const remaining = Math.min(this.archiveLimits[kind] - used, this.globalLimits[kind] - this.archiveBytes[kind]);
    if (remaining <= 0) { job[kind + 'Truncated'] = true; return; }
    let line = JSON.stringify(data) + '\n';
    if (Buffer.byteLength(line) > remaining) {
      job[kind + 'Truncated'] = true;
      const target = data.step || data;
      const field = data.step ? 'detail' : kind === 'patches' ? 'patch' : 'text';
      const value = target[field];
      if (typeof value !== 'string') return;
      target[field] = '';
      target.truncated = true;
      const room = remaining - Buffer.byteLength(JSON.stringify(data)) - 1;
      if (room <= 0) return;
      // JSON escaping may exceed the raw UTF-8 byte count.
      let lo = 0, hi = Math.min(value.length, room);
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (Buffer.byteLength(JSON.stringify(value.slice(0, mid))) - 2 <= room) lo = mid;
        else hi = mid - 1;
      }
      target[field] = value.slice(0, lo);
      line = JSON.stringify(data) + '\n';
    }
    try {
      appendFileSync(join(this.paths.jobsDir, sanitizeJobId(job.jobId) + '.' + kind + '.jsonl'), line, { mode: 0o600 });
      const bytes = Buffer.byteLength(line);
      job.archiveUsage[kind] += bytes;
      this.archiveBytes[kind] += bytes;
      return [used, bytes];
    } catch (err) { job[kind + 'Truncated'] = true; this._writeFailed(err); }
  }

  beginMessage(jobId) {
    const job = this._activeJobs.get(jobId);
    this._outputHashes.set(jobId, createHash('sha256'));
    Object.assign(job, { liveText: '', reasoningBuffer: '', replyPreview: '', outputLength: 0 });
    this._appendArchive(job, 'log', { type: 'start' });
    this.touchActiveJob(jobId);
  }

  setReply(jobId, text) {
    if (!text) return;
    const job = this._activeJobs.get(jobId);
    const fullText = String(text);
    const streamed = this._outputHashes.get(jobId);
    const matchesStream = Boolean(streamed && streamed.copy().digest('hex') === createHash('sha256').update(fullText).digest('hex'));
    let archived = matchesStream && !job.logTruncated;
    if (!archived) {
      archived = Boolean(this._appendArchive(job, 'log', { type: 'reply', text: fullText })) && !job.logTruncated;
    }
    if (!archived) {
      job._preservedReply = fullText.slice(0, MAX_FINAL_REPLY_CHARS);
      job.replyPreserved = true;
    }
    job.outputLength = fullText.length;
    job.replyPreview = fullText.slice(0, 500);
    job.liveText = fullText.slice(-MAX_LIVE_BUFFER_CHARS);
    this.touchActiveJob(jobId);
  }

  listActiveJobs() {
    this.syncPanelEventsMeta();
    return Array.from(this._activeJobs.values())
      .sort((a, b) => b.startedMono - a.startedMono)
      .map((j) => this._enrichJobConversation(this._summarizeJob(j)));
  }

  updateActiveJob(jobId, patch) {
    const job = this._activeJobs.get(jobId);
    if (!job) return null;
    if (patch.speed) patch = { ...patch, speed: normalizeSpeed(patch.speed) };
    Object.assign(job, patch, {
      revision: this.changed(), updatedAt: new Date().toISOString(),
      lastActivityMono: Date.now(),
      durationMs: Date.now() - job.startedMono,
    });
    this._persistJobFile(job, { force: false });
    return job;
  }

  touchActiveJob(jobId) {
    const job = this._activeJobs.get(jobId);
    if (!job) return;
    job.revision = this.changed();
    job.updatedAt = new Date().toISOString();
    job.lastActivityMono = Date.now();
    job.durationMs = Date.now() - job.startedMono;
  }

  appendStep(jobId, kind, label, detail = '', extra = null) {
    const job = this._activeJobs.get(jobId);
    if (!job) return;
    const now = new Date().toISOString();
    const key = extra?.key || `step_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const entry = {
      key: String(key),
      stepId: String(key),
      ts: now,
      kind: String(kind || 'info'),
      status: extra?.status || 'done',
      label: String(label || '').slice(0, 260),
      command: extra?.command ? String(extra.command).slice(0, MAX_STEP_DETAIL_CHARS) : '',
      detail: String(detail || '').slice(0, MAX_STEP_DETAIL_CHARS),
      exitCode: extra?.exitCode ?? null,
      toolName: extra?.toolName ? String(extra.toolName).slice(0, 120) : null,
    };
    entry.index = job.stepCount++;
    entry.bodyOffset = this._appendArchive(job, 'log', { type: 'step', step: { ...entry, detail: String(detail || ''), command: String(extra?.command || '') } });
    job.revision = this.changed();
    job.steps.push(entry);
    if (job.steps.length > MAX_STEP_EVENTS) {
      job.steps.splice(0, job.steps.length - MAX_STEP_EVENTS);
    }
    job.updatedAt = now;
    job.lastActivityMono = Date.now();
    job.durationMs = Date.now() - job.startedMono;
  }

  upsertStep(jobId, stepKey, { kind, status = 'done', label, command = '', detail = '', exitCode = null, toolName = null } = {}) {
    const job = this._activeJobs.get(jobId);
    if (!job) return;
    const key = String(stepKey || '').trim();
    if (!key) {
      this.appendStep(jobId, kind, label, detail, { status, command, exitCode, toolName });
      return;
    }
    const now = new Date().toISOString();
    const idx = job.steps.findIndex((s) => s.key === key);
    if (idx >= 0) {
      const prev = job.steps[idx];
      job.steps[idx] = {
        ...prev,
        key,
        stepId: key,
        ts: now,
        kind: String(kind || prev.kind || 'info'),
        status: status || prev.status || 'done',
        label: label !== undefined ? String(label).slice(0, 260) : prev.label,
        command: command ? String(command).slice(0, MAX_STEP_DETAIL_CHARS) : (prev.command || ''),
        detail: detail ? String(detail).slice(0, MAX_STEP_DETAIL_CHARS) : (prev.detail || ''),
        exitCode: exitCode !== null && exitCode !== undefined ? exitCode : (prev.exitCode ?? null),
        toolName: toolName !== null && toolName !== undefined ? String(toolName).slice(0, 120) : (prev.toolName || null),
      };
      job.steps[idx].bodyOffset = this._appendArchive(job, 'log', { type: 'step', step: { ...job.steps[idx], detail: detail || job.steps[idx].detail, command: command || job.steps[idx].command } });
      job.revision = this.changed();
    } else {
      this.appendStep(jobId, kind, label, detail, { key, status, command, exitCode, toolName });
      return;
    }
    job.updatedAt = now;
    job.lastActivityMono = Date.now();
    job.durationMs = Date.now() - job.startedMono;
  }

  appendLiveDelta(jobId, field, delta) {
    const job = this._activeJobs.get(jobId);
    if (!job || !delta) return;
    const text = String(delta);
    const output = field === 'liveText';
    this._appendArchive(job, 'log', { type: output ? 'text' : 'thinking', text });
    if (output) {
      this._outputHashes.get(jobId)?.update(text);
      job.outputLength += text.length;
      job.replyPreview = (job.replyPreview + text.slice(0, 500)).slice(0, 500);
    }
    job[field] = (job[field] + text.slice(-MAX_LIVE_BUFFER_CHARS)).slice(-MAX_LIVE_BUFFER_CHARS);
    this.touchActiveJob(jobId);
  }

  appendFilePatch(jobId, file) {
    const job = this._activeJobs.get(jobId);
    if (!job) return;
    this._appendArchive(job, 'patches', file);
    job.fileDiffCount = (job.fileDiffCount || 0) + 1;
    job.patchesTruncated ||= Boolean(file.truncated || file.binary);
    job.revision = this.changed();
  }

  finishJob(jobId, { status, responseText = '', error = null, changedFiles = [], fileDiffs = [], diffStat = '', diffText = '', tokenUsage = null, model = null, reasoningEffort = null, threadId = null, speed = null, genDurationMs = null, ttftMs = null, cancelReason = null, recovery = null, diffAttribution = 'unattributable', diffNote = '' }, { retryWrites = false } = {}) {
    const job = this._activeJobs.get(jobId);
    if (!job) return null;
    const now = new Date().toISOString();
    job.revision = this.changed();
    job.diffAttribution = diffAttribution;
    job.diffNote = diffNote;
    job.recovery = recovery;
    job.status = status;
    job.phase = status;
    job.finishedAt = now;
    job.updatedAt = now;
    job.durationMs = Date.now() - job.startedMono;
    if (model) job.model = model;
    if (reasoningEffort) job.reasoningEffort = reasoningEffort;
    if (threadId) job.threadId = threadId;
    if (responseText) this.setReply(jobId, responseText);
    job.responseText = job._preservedReply || job.replyPreview || job.liveText.slice(0, 500);
    delete job._preservedReply;
    this._outputHashes.delete(jobId);
    if (error) job.error = String(error);
    if (Array.isArray(changedFiles) && changedFiles.length) job.changedFiles = changedFiles;
    for (const file of fileDiffs) this.appendFilePatch(jobId, file);
    if (diffStat) job.diffStat = diffStat;
    if (diffText && !fileDiffs.length) this.appendFilePatch(jobId, { path: '', patch: diffText });
    if (tokenUsage) job.tokenUsage = tokenUsage;
    if (ttftMs !== null && ttftMs !== undefined) job.ttftMs = Math.max(0, Number(ttftMs) || 0);
    if (cancelReason) job.cancelReason = cancelReason;
    if (genDurationMs !== null) job.genDurationMs = Math.max(0, Number(genDurationMs) || 0);
    const outputTokens = Number(job.tokenUsage?.outputTokens) || 0;
    const speedDurationMs = job.genDurationMs || job.durationMs;
    const fallbackAvg = outputTokens > 0 && speedDurationMs > 0 ? outputTokens / (speedDurationMs / 1000) : 0;
    job.speed = normalizeSpeed({
      ...job.speed,
      ...(speed || {}),
      liveTokPerSec: 0,
      avgTokPerSec: Number(speed?.avgTokPerSec) || fallbackAvg || Number(job.speed?.avgTokPerSec) || 0,
    });

    if (retryWrites) return retryTransient(() => this._archiveJob(job)).then(
      (archived) => this._finishArchive(job, archived), (err) => this._finishArchive(job, null, err));
    let archived;
    try { archived = this._archiveJob(job); }
    catch (err) { return this._finishArchive(job, null, err); }
    return this._finishArchive(job, archived);
  }

  _finishArchive(job, archived, err) {
    const { jobId } = job;
    if (err) {
      this._writeFailed(err);
      archived = this.clean(this._cloneJob(job));
      archived.archiveError = this.clean(err?.message || String(err));
    }
    this._activeJobs.delete(jobId);
    this._lastPersistAt.delete(jobId);
    if (!this._checkpointWrites.has(jobId)) {
      try { rmSync(join(this.paths.jobsDir, sanitizeJobId(jobId) + '.json.checkpoint'), { force: true }); }
      catch (err) { this._writeFailed(err); }
    }
    this._rememberRecentFinished(archived);
    return this._cloneJob(archived);
  }

  _rememberRecentFinished(job) {
    this._recentFinishedFallback.delete(job.jobId);
    this._recentFinishedFallback.set(job.jobId, this._summarizeJob(job));
    if (this._recentFinishedFallback.size > 30) {
      const oldest = [...this._recentFinishedFallback.values()].reduce((a, b) => historyTime(a) <= historyTime(b) ? a : b);
      this._recentFinishedFallback.delete(oldest.jobId);
    }
  }

  listRecentFinished({ limit = 30 } = {}) {
    return [...this._recentFinishedFallback.values()]
      .sort((a, b) => historyTime(b) - historyTime(a))
      .slice(0, Math.max(1, Number(limit) || 30))
      .map((job) => ({ ...job }));
  }

  _archiveJob(job) {
    this.syncPanelEventsMeta();
    const archived = this.clean(this._enrichJobConversation(job));
    archived.selectionSource = normalizeSelectionSource(archived.selectionSource);
    archived.autoSelected = normalizeAutoSelected(archived.autoSelected);
    archived.speed = jobSpeed(archived);
    if (archived.archiveUsage) {
      // Full step bodies live in the bounded per-job stream.
      archived.steps = (archived.steps || []).map(({ command, detail, ...step }) => ({ ...step, hasDetail: Boolean(command || detail) }));
      archived.liveText = archived.replyPreview || '';
      archived.reasoningBuffer = '';
    }
    const cid = archived.conversationId;
    if (cid && !this.getConversationState(cid)) this.upsertConversationMeta(cid, { title: archived.conversationTitle });
    const file = this._pathsFor(cid).historyFile;
    // Stage the full result before indexing it. Boot can replay either half of this two-file commit.
    const jobBase = join(this.paths.jobsDir, sanitizeJobId(job.jobId));
    const stagedFile = jobBase + ARCHIVING_SUFFIX;
    writeJsonAtomicSync(stagedFile, archived);
    // A leading newline fences off a torn last record. Readers upsert by jobId on recovery.
    ensureDirSync(this._pathsFor(cid).dir);
    appendFileSync(file, '\n' + JSON.stringify(this._summarizeJob(archived)) + '\n', { mode: 0o600 });
    this._historyFiles.delete(file);
    renameSync(stagedFile, jobBase + '.json');
    this._saved();
    return archived;
  }

  listConversationHistory(conversationId, { limit = 60, search = '', model = '' } = {}) {
    this._promoteUnassignedHistory();
    const cid = assignedConversationId(conversationId);
    const persisted = this._readHistory(this._pathsFor(cid).historyFile);
    const fallback = [...this._recentFinishedFallback.values()]
      .filter((job) => assignedConversationId(job.conversationId) === cid)
      .map((job) => this._summarizeJob(job));
    const rows = [...new Map([...persisted, ...fallback].map((row) => [row.jobId, row])).values()]
      .filter(historyFilter(search, model))
      .sort((a, b) => historyTime(b) - historyTime(a));
    return historyPage(rows, limit, this.getConversationState(cid));
  }

  listHistory({ limit = 120, search = '', model = '', conversationId = '' } = {}) {
    if (conversationId) return this.listConversationHistory(conversationId, { limit, search, model });
    const groups = this.listConversationGroups({ limitPerConv: limit, search, model });
    return mergeConversationHistory(groups, limit);
  }

  listConversationGroups({ limitPerConv = 50, search = '', model = '' } = {}) {
    this._promoteUnassignedHistory();
    const matches = historyFilter(search, model);
    const groups = new Map();
    const knownHistoryIds = new Map();
    const addGroup = (cid, state) => {
      const group = { conversationId: cid, state, activeJobs: [], history: [], historyCount: 0, updatedAt: state?.updatedAt || 0 };
      groups.set(cid, group);
      return group;
    };
    for (const dir of this._conversationDirs()) {
      const rows = this._readHistory(join(dir, 'history.jsonl')).filter(matches).reverse();
      const state = this._conversations.get(rows[0]?.conversationId) || readJsonSafeSync(join(dir, 'state.json'));
      if (!state && !rows.length) continue;
      const group = addGroup(state?.conversationId || rows[0]?.conversationId || UNASSIGNED, state ? { ...state } : null);
      group.history = historyPage(rows, limitPerConv, state);
      group.historyCount = rows.length;
      knownHistoryIds.set(group.conversationId, new Set(rows.map((row) => row.jobId)));
      if (rows.length) group.updatedAt = Math.max(group.updatedAt, historyTime(rows[0]));
    }
    for (const job of this.listActiveJobs().filter(matches)) {
      const cid = job.conversationId || UNASSIGNED;
      const group = groups.get(cid) || addGroup(cid, this.getConversationState(cid));
      group.activeJobs.push(job);
      group.updatedAt = Math.max(group.updatedAt, historyTime(job));
    }
    for (const finished of this._recentFinishedFallback.values()) {
      const summary = this._summarizeJob(finished);
      if (!matches(summary)) continue;
      const cid = summary.conversationId || UNASSIGNED;
      const existing = groups.get(cid);
      const group = existing || addGroup(cid, this.getConversationState(cid));
      const known = knownHistoryIds.get(cid) || new Set();
      if (!known.has(summary.jobId)) {
        group.historyCount++;
        known.add(summary.jobId);
        knownHistoryIds.set(cid, known);
      }
      if (!group.history.some((row) => row.jobId === summary.jobId)) group.history.push(summary);
      group.history.sort((a, b) => historyTime(b) - historyTime(a));
      group.history = group.history.slice(0, limitPerConv);
      group.updatedAt = Math.max(group.updatedAt, historyTime(summary));
    }
    return [...groups.values()].filter((g) => (!search && !model) || g.historyCount || g.activeJobs.length)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  queryHistory({ conversationId, currentConversationId, historyScope, allConversations, cursor, limit = 50, search = '', model = '', status, since, until } = {}) {
    const pageSize = clampInt(limit, 1, 200, 50);
    const searchScope = HISTORY_SEARCH_SCOPE;
    const all = historyScope === 'all' || allConversations === true || allConversations === '1';
    const scopedId = all ? null : assignedConversationId(conversationId);
    const currentId = assignedConversationId(currentConversationId || (all ? conversationId : null));
    const bound = (raw, fallback) => {
      if (raw == null || raw === '') return fallback;
      const n = /^\d+$/.test(String(raw)) ? Number(raw) : Date.parse(raw);
      if (!Number.isFinite(n)) throw apiError('INVALID_HISTORY_FILTER', 'since/until 需要毫秒时间戳或 ISO 日期。');
      return n;
    };
    const from = bound(since, -Infinity), to = bound(until, Infinity);
    const q = String(search).trim().toLowerCase();
    const matches = historyFilter('', model);
    this._promoteUnassignedHistory();
    const folders = scopedId ? [this._pathsFor(scopedId).dir] : this._conversationDirs();
    const counts = new Map(), latest = new Map(), items = [], recent = this._recentFinishedFallback;
    let tuple = null, totalCount = 0, eligibleCount = 0;
    if (cursor) {
      try { tuple = JSON.parse(Buffer.from(cursor, 'base64url').toString()); } catch {}
      if (!Array.isArray(tuple) || !Number.isFinite(tuple[0]) || typeof tuple[1] !== 'string') throw apiError('INVALID_CURSOR', '分页游标无效。');
    }
    const compare = (a, b) => historyTime(b) - historyTime(a) || (a.jobId < b.jobId ? -1 : a.jobId > b.jobId ? 1 : 0);
    const consider = (row) => {
      const time = historyTime(row), cid = row.conversationId || UNASSIGNED;
      if (scopedId && cid !== scopedId) return;
      if (!matches(row) || (status && row.status !== status) || time < from || time > to) return;
      if (q && ![row.promptPreview, row.responsePreview, row.cwd, ...(row.attachmentPaths || []),
        ...(row.changedFiles || []).map((f) => f.path), row.jobId, row.threadId].join('\n').toLowerCase().includes(q)) return;
      totalCount++;
      counts.set(cid, (counts.get(cid) || 0) + 1);
      if (!latest.has(cid) || time > latest.get(cid)) latest.set(cid, time);
      if (tuple && (time > tuple[0] || (time === tuple[0] && row.jobId <= tuple[1]))) return;
      eligibleCount++;
      items.push(row);
      if (items.length >= pageSize * 2) { items.sort(compare); items.length = pageSize; }
    };
    for (const folder of folders) {
      for (const row of this._readHistory(join(folder, 'history.jsonl'))) if (!recent.has(row.jobId)) consider(row);
    }
    for (const row of recent.values()) consider(row);
    items.sort(compare);
    items.length = Math.min(items.length, pageSize);
    const last = items.at(-1);
    const byId = new Map();
    for (const row of items) {
      const cid = row.conversationId || UNASSIGNED;
      if (!byId.has(cid)) {
        const state = cid === UNASSIGNED ? null : this.getConversationState(cid);
        byId.set(cid, { conversationId: cid,
          conversationTitle: state?.title || row.conversationTitle || '',
          workspaceName: state?.workspaceName || basename(row.cwd || '') || '',
          count: counts.get(cid), latestAt: new Date(latest.get(cid)).toISOString(), items: [], isCurrent: Boolean(currentId && cid === currentId),
          historyCount: counts.get(cid), history: [] });
      }
      byId.get(cid).items.push(row);
      byId.get(cid).history.push(row);
    }
    const groups = [...byId.values()].sort((a, b) => Number(b.isCurrent) - Number(a.isCurrent) ||
      (Date.parse(b.latestAt) || 0) - (Date.parse(a.latestAt) || 0));
    const hasMore = eligibleCount > pageSize;
    return { items, groups, totalCount, hasMore, searchScope,
      nextCursor: hasMore ? Buffer.from(JSON.stringify([historyTime(last), last.jobId])).toString('base64url') : null };
  }

  clearHistory({ conversationId = null } = {}) {
    const cid = optionalString(conversationId);
    if (conversationId != null && !cid) throw Object.assign(new Error('Invalid conversationId'), { statusCode: 400 });
    this._promoteUnassignedHistory();
    const dirs = cid ? [this._pathsFor(cid).dir] : this._conversationDirs();
    for (const dir of dirs) {
      const file = join(dir, 'history.jsonl');
      if (existsSync(file)) this._writeHistory(file, []);
    }
    if (!cid && existsSync(this.paths.historyIndexFile)) writeTextAtomicSync(this.paths.historyIndexFile, '');
    for (const [jobId, job] of this._recentFinishedFallback) {
      if (!cid || assignedConversationId(job.conversationId) === assignedConversationId(cid)) {
        this._recentFinishedFallback.delete(jobId);
      }
    }
    const activeFiles = new Set(Array.from(this._activeJobs.keys(), (id) => sanitizeJobId(id) + '.json'));
    for (const name of readdirSync(this.paths.jobsDir)) {
      const finalName = name.endsWith(ARCHIVING_SUFFIX) ? name.slice(0, -'.pending'.length) : name;
      if (!finalName.endsWith('.json') || activeFiles.has(finalName)) continue;
      const file = join(this.paths.jobsDir, name);
      if (cid) {
        const job = readJsonSafeSync(file);
        if (!job || (this._enrichJobConversation(job).conversationId || UNASSIGNED) !== cid) continue;
      }
      rmSync(file, { force: true });
      const base = join(this.paths.jobsDir, finalName.slice(0, -5));
      for (const kind of ['log', 'patches']) {
        const archive = base + '.' + kind + '.jsonl';
        const stat = statSync(archive, { throwIfNoEntry: false });
        if (stat) {
          rmSync(archive);
          this.archiveBytes[kind] = Math.max(0, this.archiveBytes[kind] - stat.size);
        }
      }
    }
    this.changed();
  }

  _persistJobFile(job, { force = true } = {}) {
    const file = join(this.paths.jobsDir, sanitizeJobId(job.jobId) + '.json');
    if (force) { this._write(file, this.clean(job)); return; }
    const now = Date.now();
    if (this._checkpointWrites.has(job.jobId) || now - (this._lastPersistAt.get(job.jobId) || 0) < 1200) return;
    this._lastPersistAt.set(job.jobId, now);
    const snapshot = JSON.stringify(this.clean(job));
    const checkpoint = file + '.checkpoint';
    // An in-flight checkpoint can never replace a terminal archive.
    const pending = writeTextAtomic(checkpoint, snapshot).then(() => {
      this._saved();
      if (!this._activeJobs.has(job.jobId)) rmSync(checkpoint, { force: true });
    }).catch((err) => this._writeFailed(err)).finally(() => this._checkpointWrites.delete(job.jobId));
    this._checkpointWrites.set(job.jobId, pending);
  }

  async flush() { await Promise.all(this._checkpointWrites.values()); }

  _promoteUnassignedHistory() {
    this.syncPanelEventsMeta();
    if (!this._checkUnassigned) return;
    const file = this._pathsFor(null).historyFile;
    const rows = this._readHistory(file);
    if (rows.length) this._distributeHistory(rows);
    this._checkUnassigned = false;
  }

  _distributeHistory(rows, { migrating = false } = {}) {
    const byConversation = new Map();
    const unassigned = [];
    const matches = new Map();
    for (const row of new Map(rows.map((r) => [r.jobId, r])).values()) {
      const jobFile = join(this.paths.jobsDir, sanitizeJobId(row.jobId) + '.json');
      const job = readJsonSafeSync(jobFile);
      const owner = assignedConversationId(job?.conversationId);
      const enriched = this._enrichJobConversation({
        ...row, conversationId: owner || row.conversationId, cwd: row.cwd || job?.cwd,
        conversationTitle: row.conversationTitle || job?.conversationTitle,
      }, matches);
      const cid = enriched.conversationId;
      if (!cid) {
        unassigned.push(enriched);
        continue;
      }
      if (!byConversation.has(cid)) byConversation.set(cid, []);
      byConversation.get(cid).push(enriched);
      if (job && !owner) {
        writeJsonAtomicSync(jobFile, { ...job, conversationId: cid, conversationTitle: enriched.conversationTitle });
      }
    }
    for (const [cid, entries] of byConversation) {
      if (!this.getConversationState(cid)) this.upsertConversationMeta(cid, { title: entries[0].conversationTitle });
      const file = this._pathsFor(cid).historyFile;
      this._writeHistory(file, [...entries, ...this._readHistory(file)]);
    }
    // Commit destinations before removing promoted rows, so a retry can upsert by job ID.
    const file = this._pathsFor(null).historyFile;
    if (migrating && unassigned.length) {
      this._writeHistory(file, [...unassigned, ...this._readHistory(file)]);
    } else if (!migrating && byConversation.size) {
      this._writeHistory(file, unassigned);
    }
  }

  _enrichJobConversation(job, matchesByCwd) {
    const explicit = assignedConversationId(job.conversationId);
    let meta = this.getConversationState(explicit);
    if (!explicit && job.cwd) {
      if (matchesByCwd?.has(job.cwd)) {
        meta = matchesByCwd.get(job.cwd);
      } else {
        const matches = this.workspaceMatches(job.cwd);
        meta = matches.length === 1 ? matches[0].meta : null;
        matchesByCwd?.set(job.cwd, meta);
      }
    }
    return {
      ...job,
      conversationId: explicit || meta?.conversationId || null,
      conversationTitle: job.conversationTitle || meta?.title || '',
    };
  }

  _summarizeJob(job) {
    if (!Object.hasOwn(job, 'prompt') && Object.hasOwn(job, 'promptPreview')) return { ...job };
    const reply = job.replyPreview || job.responseText || job.liveText || '';
    const lastStep = job.steps?.length ? job.steps[job.steps.length - 1] : null;
    return {
      jobId: job.jobId,
      mode: job.mode,
      status: job.status,
      phase: job.phase,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      finishedAt: job.finishedAt,
      durationMs: job.status === 'running' ? Date.now() - job.startedMono : job.durationMs,
      idleMs: job.status === 'running' ? Date.now() - job.lastActivityMono : 0,
      ttftMs: job.ttftMs ?? null,
      cancelReason: job.cancelReason || null,
      model: job.model,
      ...(job.modelFullId ? { modelFullId: job.modelFullId } : {}),
      reasoningEffort: job.reasoningEffort,
      selectionSource: normalizeSelectionSource(job.selectionSource),
      autoSelected: normalizeAutoSelected(job.autoSelected),
      sandbox: canonicalSandbox(job.sandbox), ...(job.sandbox === 'workspace-write' ? { legacySandboxNeedsConfirm: true } : {}),
      cwd: job.cwd,
      conversationId: job.conversationId || null,
      conversationTitle: job.conversationTitle || '',
      threadId: job.threadId,
      sessionKey: job.sessionKey,
      promptPreview: (job.prompt || '').slice(0, 320),
      responsePreview: reply.slice(0, 500),
      responseLength: job.outputLength ?? reply.length, outputLength: job.outputLength ?? reply.length,
      revision: job.revision || 1, diffAttribution: job.diffAttribution, diffNote: job.diffNote, recovery: job.recovery,
      logTruncated: Boolean(job.logTruncated), patchesTruncated: Boolean(job.patchesTruncated),
      lastStep: lastStep ? lastStep.label : '',
      stepCount: job.stepCount ?? job.steps?.length ?? 0,
      attachmentPaths: (job.files || []).map((f) => f.path).filter(Boolean).slice(0, 12),
      changedFiles: (job.changedFiles || []).map((file) => ({ ...file })),
      fileDiffCount: job.fileDiffCount ?? job.fileDiffs?.length ?? 0,
      diffStat: job.diffStat || '',
      tokenUsage: job.tokenUsage ? {
        ...job.tokenUsage,
        contextUsage: job.tokenUsage.contextUsage ? { ...job.tokenUsage.contextUsage } : null,
      } : null,
      speed: jobSpeed(job),
      genDurationMs: Math.max(0, Number(job.genDurationMs) || 0),
      error: job.error || null,
      archiveError: job.archiveError || null,
    };
  }

  _cloneJob(job) {
    return JSON.parse(JSON.stringify(job));
  }
}

function sanitizeJobId(id) {
  return String(id || 'unknown').replace(/[^A-Za-z0-9._-]/g, '_');
}
