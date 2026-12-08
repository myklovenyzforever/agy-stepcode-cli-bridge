/**
 * @fileoverview Persistent local storage for settings, full job records (no truncation), history index, and sessions.
 */

import { existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AGENT_AUTO,
  AUTO_MAX_REASONING_EFFORTS,
  DEFAULT_AUTO_MAX_REASONING_EFFORT,
  ensureDirSync,
  getBridgePaths,
  getConversationStoragePaths,
  getWorkspaceMatches,
  normalizeWindowsPath,
  readJsonSafeSync,
  REASONING_EFFORTS,
  SANDBOX_MODES,
  writeJsonAtomicSync,
  writeTextAtomicSync,
} from './paths.mjs';

const MAX_HISTORY_RECORDS = 200;
const MAX_CONVERSATIONS = 300;
const MAX_STEP_EVENTS = 160;
const MAX_LIVE_BUFFER_CHARS = 250_000;
const MAX_STEP_DETAIL_CHARS = 12_000;
const SETTINGS_SCHEMA_VERSION = 3;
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
  defaultSandbox: 'workspace-write',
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
    defaultSandbox: SANDBOX_MODES.includes(sandbox) ? sandbox : DEFAULT_SETTINGS.defaultSandbox,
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

function readHistoryFile(file) {
  if (!existsSync(file)) return [];
  const rows = [];
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line) continue;
    try {
      const row = JSON.parse(line);
      if (row?.jobId) rows.push(row);
    } catch {
      // A truncated line in a legacy index must not hide the other jobs.
    }
  }
  return rows;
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
  constructor(dataDir, clean = (v) => v) {
    this.clean = clean;
    this.paths = getBridgePaths(dataDir);
    ensureDirSync(this.paths.dataDir);
    ensureDirSync(this.paths.jobsDir);
    ensureDirSync(this.paths.clientsDir);
    ensureDirSync(this.paths.conversationsDir);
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
    this._recentFinishedFallback = new Map();
    this._lastPersistAt = new Map();
    const upgrading = Number(rawSettings?.settingsVersion || 1) < SETTINGS_SCHEMA_VERSION;
    const marker = join(this.paths.conversationsDir, '.migrated-v3');
    const migrate = !existsSync(marker);
    if (upgrading || migrate) this._migrateConversationStates(rawSettings, upgrading);
    const saved = this._conversationDirs().map((dir) => readJsonSafeSync(join(dir, 'state.json')))
      .filter((s) => s?.conversationId).sort((a, b) => a.updatedAt - b.updatedAt);
    this._conversations = new Map(saved.slice(-MAX_CONVERSATIONS).map((s) => [s.conversationId, s]));
    this.syncPanelEventsMeta();
    if (migrate && existsSync(this.paths.historyIndexFile)) {
      this._distributeHistory(readHistoryFile(this.paths.historyIndexFile), { migrating: true });
      writeTextAtomicSync(marker, '3\n');
    }
    if (upgrading) writeJsonAtomicSync(this.paths.settingsFile, this._settings);
    this._reconcileOrphanedJobsOnBoot();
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
    this._historyFiles.set(file, { stamp, rows });
    if (this._historyFiles.size > MAX_CONVERSATIONS) this._historyFiles.delete(this._historyFiles.keys().next().value);
    return rows;
  }

  _writeHistory(file, rows) {
    const unique = new Map(rows.map((row) => [row.jobId, row]));
    const kept = [...unique.values()].sort((a, b) => historyTime(a) - historyTime(b)).slice(-MAX_HISTORY_RECORDS);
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

  _reconcileOrphanedJobsOnBoot() {
    const files = readdirSync(this.paths.jobsDir);
    for (const name of files.filter((f) => f.endsWith(ARCHIVING_SUFFIX))) {
      const staged = readJsonSafeSync(join(this.paths.jobsDir, name));
      if (staged?.jobId) this._rememberRecentFinished(this._archiveJob(staged));
    }
    for (const name of files.filter((f) => f.endsWith('.json'))) {
      const rec = readJsonSafeSync(join(this.paths.jobsDir, name));
      if (rec?.status === 'running') {
        rec.jobId ||= name.slice(0, -5);
        rec.status = 'interrupted';
        rec.finishedAt = new Date().toISOString();
        rec.error = 'Bridge daemon restarted while job was in progress.';
        rec.phase = rec.status;
        rec.updatedAt = rec.finishedAt;
        this._rememberRecentFinished(this._archiveJob(rec));
      }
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
    const merged = normalizeSettings({ ...this._settings, ...defaults });
    writeJsonAtomicSync(this.paths.settingsFile, merged);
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
    return state?.conversationId === cid ? { ...state } : null;
  }

  updateConversationState(conversationId, patch = {}, now = Date.now()) {
    const cid = assignedConversationId(conversationId);
    if (!cid) return null;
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
    if (patch.sandbox !== undefined) state.sandbox = SANDBOX_MODES.includes(patch.sandbox) ? patch.sandbox : null;
    if (prev && Object.keys(state).every((key) => state[key] === prev[key])) return prev;
    state.updatedAt = prev ? Math.max(now, timestamp(prev.updatedAt) + 1) : now;
    writeJsonAtomicSync(this._pathsFor(cid).stateFile, this.clean(state));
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
    return Object.fromEntries(Array.from(this._conversations, ([cid, meta]) => [cid, { ...meta }]));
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
        } catch {
          // A malformed workspace URI or a transient write failure only affects this event.
        }
      }
    } catch {
      // The Sidecar creates the events directory on demand.
    }
  }

  getThreads() {
    return { ...this._threads };
  }

  saveThreadMeta(threadId, meta) {
    if (!threadId) return;
    const prev = this._threads[threadId] || {};
    this._threads[threadId] = {
      ...prev,
      ...meta,
      threadId,
      cwd: meta?.cwd ? normalizeWindowsPath(meta.cwd) : prev.cwd,
      updatedAt: new Date().toISOString(),
    };
    writeJsonAtomicSync(this.paths.threadsFile, this.clean(this._threads));
  }

  deleteThreadMeta(threadId) {
    if (!threadId || !this._threads[threadId]) return;
    delete this._threads[threadId];
    writeJsonAtomicSync(this.paths.threadsFile, this.clean(this._threads));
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
    if (cid) this.upsertConversationMeta(cid, { title: conversationTitle });
    const now = new Date().toISOString();
    const job = {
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
      sandbox: sandbox || 'workspace-write',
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
    this._persistJobFile(job);
    return this._cloneJob(job);
  }

  getActiveJob(jobId) {
    const j = this._activeJobs.get(jobId);
    if (!j) return null;
    const job = this._cloneJob(j);
    job.durationMs = Date.now() - j.startedMono;
    job.speed = jobSpeed(j);
    return job;
  }

  getJob(jobId) {
    this.syncPanelEventsMeta();
    const file = join(this.paths.jobsDir, `${sanitizeJobId(jobId)}.json`);
    const fallback = this._recentFinishedFallback.get(jobId);
    const job = this.getActiveJob(jobId) || (fallback ? this._cloneJob(fallback) : null) || readJsonSafeSync(file, null);
    return job ? this._enrichJobConversation(job) : null;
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
      updatedAt: new Date().toISOString(),
      lastActivityMono: Date.now(),
      durationMs: Date.now() - job.startedMono,
    });
    this._persistJobFile(job, { force: false });
    return job;
  }

  touchActiveJob(jobId) {
    const job = this._activeJobs.get(jobId);
    if (!job) return;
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
    let next = `${job[field] || ''}${delta}`;
    if (next.length > MAX_LIVE_BUFFER_CHARS) {
      const keepTail = Math.floor(MAX_LIVE_BUFFER_CHARS * 0.85);
      next = `...[earlier stream omitted to prevent memory bloat]...\n${next.slice(-keepTail)}`;
    }
    job[field] = next;
    job.updatedAt = new Date().toISOString();
    job.lastActivityMono = Date.now();
    job.durationMs = Date.now() - job.startedMono;
  }

  finishJob(jobId, { status, responseText = '', error = null, changedFiles = [], fileDiffs = [], diffStat = '', diffText = '', tokenUsage = null, model = null, reasoningEffort = null, threadId = null, speed = null, genDurationMs = null, ttftMs = null, cancelReason = null }) {
    const job = this._activeJobs.get(jobId);
    if (!job) return null;
    const now = new Date().toISOString();
    job.status = status;
    job.phase = status;
    job.finishedAt = now;
    job.updatedAt = now;
    job.durationMs = Date.now() - job.startedMono;
    if (model) job.model = model;
    if (reasoningEffort) job.reasoningEffort = reasoningEffort;
    if (threadId) job.threadId = threadId;
    if (responseText) job.responseText = responseText;
    else if (job.liveText && !job.responseText) job.responseText = job.liveText;
    if (error) job.error = String(error);
    if (Array.isArray(changedFiles) && changedFiles.length) job.changedFiles = changedFiles;
    if (Array.isArray(fileDiffs) && fileDiffs.length) job.fileDiffs = fileDiffs;
    if (diffStat) job.diffStat = diffStat;
    if (diffText) job.diffText = diffText;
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

    let archived;
    try {
      archived = this._archiveJob(job);
    } catch (err) {
      archived = this.clean(this._cloneJob(job));
      archived.archiveError = this.clean(err?.message || String(err));
    }
    this._activeJobs.delete(jobId);
    this._lastPersistAt.delete(jobId);
    this._rememberRecentFinished(archived);
    return this._cloneJob(archived);
  }

  _rememberRecentFinished(job) {
    this._recentFinishedFallback.delete(job.jobId);
    this._recentFinishedFallback.set(job.jobId, this._cloneJob(job));
    while (this._recentFinishedFallback.size > 30) {
      this._recentFinishedFallback.delete(this._recentFinishedFallback.keys().next().value);
    }
  }

  listRecentFinished({ limit = 30 } = {}) {
    return [...this._recentFinishedFallback.values()]
      .sort((a, b) => historyTime(b) - historyTime(a))
      .slice(0, Math.max(1, Number(limit) || 30))
      .map((job) => this._summarizeJob(job));
  }

  _archiveJob(job) {
    this.syncPanelEventsMeta();
    const archived = this.clean(this._enrichJobConversation(job));
    archived.selectionSource = normalizeSelectionSource(archived.selectionSource);
    archived.autoSelected = normalizeAutoSelected(archived.autoSelected);
    archived.speed = jobSpeed(archived);
    const cid = archived.conversationId;
    if (cid && !this.getConversationState(cid)) this.upsertConversationMeta(cid, { title: archived.conversationTitle });
    const file = this._pathsFor(cid).historyFile;
    // Stage the full result before indexing it. Boot can replay either half of this two-file commit.
    const jobBase = join(this.paths.jobsDir, sanitizeJobId(job.jobId));
    const stagedFile = jobBase + ARCHIVING_SUFFIX;
    writeJsonAtomicSync(stagedFile, archived);
    this._writeHistory(file, [...this._readHistory(file), this._summarizeJob(archived)]);
    renameSync(stagedFile, jobBase + '.json');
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
    }
  }

  _persistJobFile(job, { force = true } = {}) {
    try {
      const now = Date.now();
      if (!force) {
        const last = this._lastPersistAt.get(job.jobId) || 0;
        if (now - last < 1200) return;
      }
      this._lastPersistAt.set(job.jobId, now);
      const file = join(this.paths.jobsDir, `${sanitizeJobId(job.jobId)}.json`);
      const checkpoint = {
        ...job,
        liveText: String(job.liveText || '').slice(-20_000),
        reasoningBuffer: String(job.reasoningBuffer || '').slice(-12_000),
        diffText: '',
        fileDiffs: [],
      };
      writeJsonAtomicSync(file, this.clean(checkpoint));
    } catch {
      // ignore disk write errors during hot streaming
    }
  }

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
        const matches = getWorkspaceMatches(job.cwd, this._conversations.values());
        matches.sort((a, b) => Number(b.exact) - Number(a.exact)
          || (b.meta.workspacePath?.length || 0) - (a.meta.workspacePath?.length || 0)
          || b.meta.updatedAt - a.meta.updatedAt);
        meta = matches[0]?.meta;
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
    const reply = job.responseText || job.liveText || '';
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
      sandbox: job.sandbox,
      cwd: job.cwd,
      conversationId: job.conversationId || null,
      conversationTitle: job.conversationTitle || '',
      threadId: job.threadId,
      sessionKey: job.sessionKey,
      promptPreview: (job.prompt || '').slice(0, 320),
      responsePreview: reply.slice(0, 500),
      responseLength: reply.length,
      lastStep: lastStep ? lastStep.label : '',
      stepCount: job.steps?.length || 0,
      changedFiles: (job.changedFiles || []).slice(0, 30).map((file) => ({ ...file })),
      fileDiffCount: Array.isArray(job.fileDiffs) ? job.fileDiffs.length : 0,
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
