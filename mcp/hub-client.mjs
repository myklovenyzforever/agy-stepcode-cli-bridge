/**
 * @fileoverview Client helper for Sidecar and MCP processes to ensure and talk to the shared Control Hub.
 */

import { execFile, spawn } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { join } from 'node:path';
import {
  ensureDirSync,
  getBridgePaths,
  isProcessAlive,
  PLUGIN_ROOT,
  readJsonSafeSync,
  resolveBridgeDataDir,
  writeJsonAtomicSync,
} from '../lib/paths.mjs';

const exec = promisify(execFile);

export async function processBirth(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    if (process.platform === 'win32') {
      const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        '(Get-Process -Id ' + pid + ' -ErrorAction Stop).StartTime.ToUniversalTime().Ticks.ToString()'],
      { windowsHide: true, timeout: 2500 });
      return stdout.trim() || null;
    }
    if (process.platform === 'linux') {
      const stat = await readFile('/proc/' + pid + '/stat', 'utf8');
      return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    }
    return (await exec('ps', ['-o', 'lstart=', '-p', String(pid)], { timeout: 1500 })).stdout.trim() || null;
  } catch { return null; }
}

export const HUB_PROTOCOL_VERSION = 2;

export function isCompatibleHubVersion(version, protocolVersion) {
  if (protocolVersion != null) return protocolVersion === HUB_PROTOCOL_VERSION;
  const major = Number.parseInt(String(version || '').split('.')[0], 10);
  return major === HUB_PROTOCOL_VERSION;
}

export function sameOwner(a, b) {
  return Boolean(a?.instanceId && a.bootGen != null && a.pid === b?.pid &&
    a.instanceId === b.instanceId && a.bootGen === b.bootGen &&
    (!a.processBirth || !b.processBirth || a.processBirth === b.processBirth));
}

export async function diagnoseOwner(lease, lock) {
  if (!lock?.pid && !lease) return { reason: 'lease_missing' };
  const owner = lock || lease;
  if (!isProcessAlive(owner.pid)) return { reason: 'owner_exited' };
  const birthDiagnosis = async (reason) => {
    const birth = owner.processBirth && await processBirth(owner.pid);
    return { reason: birth && birth !== owner.processBirth ? 'pid_reused' : reason };
  };
  if (!lease?.token || !Number.isInteger(lease.port) || lease.port < 1 || lease.port > 65535) {
    return birthDiagnosis('owner_starting');
  }
  if (!lease.instanceId || lease.bootGen == null) return birthDiagnosis('legacy_owner');
  if (!sameOwner(lease, lock)) return birthDiagnosis('lock_identity_mismatch');
  try {
    const res = await fetch('http://127.0.0.1:' + lease.port + '/api/ping', {
      headers: { 'X-Bridge-Token': lease.token }, redirect: 'error', signal: AbortSignal.timeout(1200),
    });
    if (!res.ok) { await res.body?.cancel(); return birthDiagnosis('authentication_failed'); }
    const ping = await res.json();
    if (ping.ok !== true || ping.port !== lease.port || !sameOwner(lease, ping)) {
      return birthDiagnosis('ping_identity_mismatch');
    }
    if (!isCompatibleHubVersion(ping.version, ping.protocolVersion)) {
      return birthDiagnosis('ping_version_mismatch');
    }
    return { reason: 'owner_verified', lease, ping };
  } catch { return birthDiagnosis('owner_unresponsive'); }
}

export class HubClient {
  constructor({ role = 'client', dataDir = resolveBridgeDataDir() } = {}) {
    this.role = role;
    this.dataDir = dataDir;
    this.paths = getBridgePaths(dataDir);
    this.clientFile = join(this.paths.clientsDir, `${role}-${process.pid}.json`);
    this._ensuring = null;
    ensureDirSync(this.paths.clientsDir);
    this.registerClient();
  }

  registerClient() {
    try {
      if (existsSync(this.clientFile)) return;
      writeJsonAtomicSync(this.clientFile, {
        role: this.role,
        pid: process.pid,
        registeredAt: Date.now(),
      });
    } catch {
      // ignore
    }
  }

  unregisterClient() {
    try {
      if (existsSync(this.clientFile)) rmSync(this.clientFile, { force: true });
    } catch {
      // ignore
    }
  }

  async _pingLease(lease) {
    this.ownerDiagnosis = await diagnoseOwner(lease, readJsonSafeSync(this.paths.lockFile));
    if (this.ownerDiagnosis.reason !== 'owner_verified') return null;
    if (this.ownerDiagnosis.ping.draining && existsSync(this.clientFile)) {
      const response = await fetch('http://127.0.0.1:' + lease.port + '/api/client-heartbeat', { method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Bridge-Token': lease.token }, redirect: 'error',
        body: JSON.stringify({ pid: process.pid, role: this.role }), signal: AbortSignal.timeout(1200) });
      await response.body?.cancel();
    }
    return lease;
  }

  async ensureHub() {
    this.registerClient();
    const existing = await this._pingLease(readJsonSafeSync(this.paths.leaseFile, null));
    if (existing) return existing;

    if (this._ensuring) return this._ensuring;
    this._ensuring = this._spawnAndWaitHub().finally(() => {
      this._ensuring = null;
    });
    return this._ensuring;
  }

  async _spawnAndWaitHub() {
    // Double check right before spawning
    const recheck = await this._pingLease(readJsonSafeSync(this.paths.leaseFile, null));
    if (recheck) return recheck;

    const lock = readJsonSafeSync(this.paths.lockFile, null);
    const daemonAlreadyStarting = lock?.pid && isProcessAlive(lock.pid) && this.ownerDiagnosis?.reason !== 'pid_reused';
    if (!daemonAlreadyStarting) {
      const daemonPath = join(PLUGIN_ROOT, 'bridge-daemon.mjs');
      const child = spawn(process.execPath, [daemonPath], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: {
          ...process.env,
          AGY_STEPCODE_DATA_DIR: this.dataDir,
        },
      });
      child.unref();
    }

    const deadline = Date.now() + 9000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 200));
      const lease = await this._pingLease(readJsonSafeSync(this.paths.leaseFile, null));
      if (lease) return lease;
    }
    const reason = this.ownerDiagnosis?.reason || 'lease_missing';
    const message = reason === 'ping_version_mismatch'
      ? 'Control Hub 协议版本不兼容（ping_version_mismatch），请在 Antigravity 插件管理中重载 agy-stepcode-bridge。'
      : 'Control Hub 无法确认所有者（' + reason + '）。';
    throw Object.assign(new Error(message), { errorCode: 'HUB_OWNER_UNAVAILABLE', details: { reason }, statusCode: 503 });
  }

  async callApi(path, { method = 'GET', body = undefined, timeoutMs = 150_000 } = {}) {
    const lease = await this.ensureHub();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    timer.unref?.();
    try {
      const res = await fetch(`http://127.0.0.1:${lease.port}${path}`, {
        method, redirect: 'error',
        headers: {
          'X-Bridge-Token': lease.token,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: ctrl.signal,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const err = new Error(data?.error || `HTTP ${res.status}`);
        Object.assign(err, { statusCode: res.status, errorCode: data.errorCode, details: data.details });
        throw err;
      }
      return data;
    } finally {
      clearTimeout(timer);
    }
  }
}
