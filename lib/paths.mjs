/**
 * @fileoverview Shared path resolution, lease metadata paths, and atomic filesystem helpers.
 */

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = resolve(HERE, '..');

export const REASONING_EFFORTS = Object.freeze(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
export const AGENT_AUTO = '__agent_auto__';
export const AUTO_MAX_REASONING_EFFORTS = Object.freeze(['high', 'xhigh', 'max']);
export const DEFAULT_AUTO_MAX_REASONING_EFFORT = 'max';
export const STEP5_SWEET_SPOT_EFFORT = 'high';

export const SANDBOX_MODES = Object.freeze(['read-only', 'full-access']);

export function canonicalSandbox(value) {
  return value === 'danger-full-access' ? 'full-access' : SANDBOX_MODES.includes(value) ? value : null;
}

export function apiError(errorCode, message, details, statusCode = 400) {
  return Object.assign(new Error(message), { errorCode, statusCode, details });
}

export async function retryTransient(operation) {
  for (let attempt = 0; ; attempt++) {
    try { return await operation(); }
    catch (err) {
      if (attempt >= 5 || !['EBUSY', 'EPERM', 'EACCES'].includes(err.code)) throw err;
      await delay(15 * 2 ** attempt);
    }
  }
}

export async function writeTextAtomic(file, content, beforeRename) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    await retryTransient(() => writeFile(tmp, content, { mode: 0o600 }));
    await retryTransient(() => { beforeRename?.(); return rename(tmp, file); });
  } finally { await retryTransient(() => rm(tmp, { force: true })); }
}

export function resolveWorkspacePath(input, cwd) {
  if (typeof input !== 'string' || !input.trim()) throw apiError('PATH_REQUIRED', '需要文件路径。', { resolvedRoot: cwd });
  return normalizeWindowsPath(resolve(cwd || '.', input));
}

export function resolveGeminiBaseDir(env = process.env, homeDir = homedir()) {
  const raw = String(env?.ANTIGRAVITY_GEMINI_DIR || '').trim();
  return raw || join(homeDir, '.gemini');
}

export function resolveStepCodeHomeDir(env = process.env, homeDir = homedir()) {
  const raw = String(env?.STEPCODE_HOME || '').trim();
  return raw || join(homeDir, '.stepcode');
}

export function resolveBridgeDataDir(env = process.env, homeDir = homedir()) {
  const explicit = String(env?.AGY_STEPCODE_DATA_DIR || '').trim();
  if (explicit) return resolve(explicit);
  const base = resolveGeminiBaseDir(env, homeDir);
  return join(base, 'antigravity', 'sidecar_data', 'agy-stepcode-bridge');
}

export function getBridgePaths(dataDir = resolveBridgeDataDir()) {
  const root = resolve(dataDir);
  return {
    dataDir: root,
    jobsDir: join(root, 'jobs'),
    conversationsDir: join(root, 'conversations'),
    clientsDir: join(root, 'clients'),
    leaseFile: join(root, 'hub-lease.json'),
    lockFile: join(root, 'hub.lock'),
    settingsFile: join(root, 'settings.json'),
    historyIndexFile: join(root, 'history-index.jsonl'),
    threadsFile: join(root, 'threads.json'),
    conversationsFile: join(root, 'conversations.json'),
    logFile: join(root, 'hub.log'),
  };
}

function hashedConversationName(cid) {
  return '~' + createHash('sha256').update(cid).digest('hex');
}

export function sanitizeConversationDirName(cid) {
  const id = String(cid ?? '').trim();
  if (!id || id === '__unassigned__') return '__unassigned__';
  const portable = /^[a-z0-9_-][a-z0-9._-]{0,127}$/i.test(id) && !id.endsWith('.');
  const reserved = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(id) || id.toLowerCase() === '__unassigned__';
  return portable && !reserved ? id : hashedConversationName(id);
}

export function getConversationStoragePaths(dataDir, cid) {
  const root = join(resolve(dataDir), 'conversations');
  const name = sanitizeConversationDirName(cid);
  let dir = join(root, name);
  // On case-insensitive volumes two distinct host IDs can resolve to the same directory.
  if (existsSync(dir) && basename(realpathSync.native(dir)) !== name) {
    dir = join(root, hashedConversationName(String(cid).trim()));
  }
  return { dir, stateFile: join(dir, 'state.json'), historyFile: join(dir, 'history.jsonl') };
}

export function ensureDirSync(dirPath) {
  if (!existsSync(dirPath)) {
    mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  }
}

function retryTransientSync(operation) {
  for (let attempt = 0; ; attempt++) {
    try { return operation(); }
    catch (err) {
      if (attempt >= 3 || !['EBUSY', 'EPERM', 'EACCES'].includes(err.code)) throw err;
      const until = Date.now() + 10 * (attempt + 1);
      while (Date.now() < until) { /* brief bounded wait for transient Windows lock */ }
    }
  }
}

export function writeTextAtomicSync(filePath, content, { createOnly = false } = {}) {
  ensureDirSync(dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    retryTransientSync(() => writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' }));
    if (createOnly) {
      // Publish a complete file without replacing a conversation created by another writer.
      retryTransientSync(() => linkSync(tmpPath, filePath));
      try { rmSync(tmpPath); } catch { /* The committed link is already durable to readers. */ }
    } else retryTransientSync(() => renameSync(tmpPath, filePath));
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

export function writeJsonAtomicSync(filePath, data, options) {
  writeTextAtomicSync(filePath, JSON.stringify(data, null, 2), options);
}

export function readJsonSafeSync(filePath, fallback = null) {
  try {
    if (!existsSync(filePath)) return fallback;
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

export function normalizeWindowsPath(inputPath) {
  const raw = String(inputPath || '').trim();
  if (!raw) return '';
  if (raw.startsWith('\\\\?\\UNC\\')) {
    return '\\\\' + raw.slice(8);
  }
  if (raw.startsWith('\\\\?\\')) {
    return raw.slice(4);
  }
  return resolve(raw);
}

export function getWorkspaceMatches(cwd, conversations) {
  const key = (p) => {
    const value = normalizeWindowsPath(p);
    return process.platform === 'win32' ? value.toLowerCase() : value;
  };
  const directory = key(cwd);
  if (!directory) return [];
  return Array.from(conversations).filter((meta) => key(meta.workspacePath) === directory)
    .map((meta) => ({ meta, exact: true }));
}

export function isProcessAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}
