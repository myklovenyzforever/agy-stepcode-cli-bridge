/**
 * @fileoverview Single-leader Control Hub daemon hosting StepCodeBridgeHub, HttpBridgeServer, and CDP capsule injector.
 */

import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { processBirth, sameOwner } from './mcp/hub-client.mjs';
import { closeSync, existsSync, openSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { CdpCapsuleInjector } from './lib/cdp-injector.mjs';
import { HttpBridgeServer } from './lib/http-bridge.mjs';
import { StepCodeBridgeHub } from './lib/hub-service.mjs';
import {
  ensureDirSync,
  getBridgePaths,
  isProcessAlive,
  readJsonSafeSync,
  resolveBridgeDataDir,
  writeJsonAtomicSync,
} from './lib/paths.mjs';

const DATA_DIR = resolveBridgeDataDir();
const paths = getBridgePaths(DATA_DIR);
ensureDirSync(paths.dataDir);
ensureDirSync(paths.clientsDir);

const identity = { pid: process.pid, instanceId: randomUUID(), bootGen: Date.now(), processBirth: await processBirth(process.pid) };
const graceOverride = Number(process.env.AGY_STEPCODE_DRAIN_GRACE_MS ?? 45000);
const graceMs = Number.isFinite(graceOverride) ? Math.max(0, graceOverride) : 45000;

async function ownerGone(owner) {
  if (!isProcessAlive(owner?.pid)) return true;
  if (!owner.processBirth) return false;
  const birth = await processBirth(owner.pid);
  return Boolean(birth && birth !== owner.processBirth);
}

async function recoverStaleLock() {
  const guard = paths.lockFile + '.recovery.tmp';
  let fd;
  try {
    fd = openSync(guard, 'wx', 0o600);
    writeFileSync(fd, JSON.stringify(identity));
    // A second contender may already have replaced the stale lock we just observed.
    const owner = readJsonSafeSync(paths.lockFile);
    const stamp = statSync(paths.lockFile, { throwIfNoEntry: false });
    if (!stamp || (!owner && Date.now() - stamp.mtimeMs < 2500) || !(await ownerGone(owner))) return;
    const latest = statSync(paths.lockFile, { throwIfNoEntry: false });
    if (latest?.ino !== stamp.ino || latest?.mtimeMs !== stamp.mtimeMs) return;
    rmSync(paths.lockFile, { force: true });
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    const stamp = statSync(guard, { throwIfNoEntry: false });
    if (stamp && Date.now() - stamp.mtimeMs > 2500 && await ownerGone(readJsonSafeSync(guard))) {
      rmSync(guard, { force: true });
    }
    await delay(150);
  } finally {
    if (fd !== undefined) { closeSync(fd); rmSync(guard, { force: true }); }
  }
}

async function acquireLeaderLock() {
  const payload = JSON.stringify({ ...identity, startedAt: identity.bootGen });
  for (let attempt = 0; attempt < 25; attempt++) {
    try {
      const fd = openSync(paths.lockFile, 'wx', 0o600);
      try {
        writeFileSync(fd, payload, 'utf8');
      } finally {
        closeSync(fd);
      }
      return true;
    } catch (err) {
      if (err?.code !== 'EEXIST') break;
      const existing = readJsonSafeSync(paths.lockFile, null);
      if (existing?.pid && !(await ownerGone(existing))) {
        // Another live daemon owns hub.lock (maybe still warming up httpBridge); wait briefly or exit cleanly
        const lease = readJsonSafeSync(paths.leaseFile, null);
        if (sameOwner(lease, existing) && lease?.port && lease?.token) {
          console.error(`[agy-stepcode-bridge] Control Hub already running (pid=${existing.pid}, port=${lease.port}).`);
          return false;
        }
        await delay(150);
        continue;
      }
      // Guard against deleting a brand-new 0-byte 'wx' lock while its owner is writing the PID
      if (!existing) {
        try {
          if (Date.now() - statSync(paths.lockFile).mtimeMs < 2500) {
            await delay(150);
            continue;
          }
        } catch {
          // ignore
        }
      }
      await recoverStaleLock();
    }
  }
  const existing = readJsonSafeSync(paths.lockFile, null);
  if (existing?.pid && existing.pid !== process.pid && isProcessAlive(existing.pid)) {
    return false;
  }
  throw new Error('Unable to acquire exclusive Hub lock.');
}

if (!(await acquireLeaderLock())) {
  process.exit(0);
}

const hub = new StepCodeBridgeHub({ dataDir: DATA_DIR, ...identity });
let sawClientRegistration = readdirSync(paths.clientsDir).some((name) =>
  name.endsWith('.json') && isProcessAlive(readJsonSafeSync(join(paths.clientsDir, name))?.pid));
const bootTime = Date.now();

let cdpInjector = null;
const httpBridge = new HttpBridgeServer({
  hub,
  onSettingsChanged: () => { cdpInjector?.settingsChanged(); },
  onClientHeartbeat: (info) => {
    if (!Number.isSafeInteger(info?.pid) || !/^[a-z0-9_-]+$/i.test(info.role || '') || !isProcessAlive(info.pid)) return;
    const record = readJsonSafeSync(join(paths.clientsDir, info.role + '-' + info.pid + '.json'));
    if (record?.pid === info.pid) {
      sawClientRegistration = true;
      hub.draining = false;
      hub.drainDeadline = null;
      publishLease();
    }
  },
});

cdpInjector = new CdpCapsuleInjector({ hub, httpBridge });
hub.getCdpStatus = () => cdpInjector.getStatus();

let shuttingDown = false;
async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    await cdpInjector.dispose();
  } catch {
    // ignore
  }
  await Promise.allSettled([httpBridge.stop(), hub.shutdown()]);
  try {
    const curLease = readJsonSafeSync(paths.leaseFile, null);
    if (sameOwner(curLease, identity)) rmSync(paths.leaseFile, { force: true });
    const curLock = readJsonSafeSync(paths.lockFile, null);
    if (sameOwner(curLock, identity)) rmSync(paths.lockFile, { force: true });
  } catch {
    // ignore
  }
  process.exit(code);
}

process.on('SIGINT', () => void shutdown(0));
process.on('SIGTERM', () => void shutdown(0));

await httpBridge.start();
function publishLease() { writeJsonAtomicSync(paths.leaseFile, {
  ...identity, version: '2.2.1', draining: hub.draining, activeJobs: hub.runner.jobs.size, drainDeadline: hub.drainDeadline,
  port: httpBridge.port,
  token: httpBridge.token,
  url: httpBridge.baseUrl,
  startedAt: bootTime,
  updatedAt: Date.now(),
}); }
publishLease();

// Never attach CDP capsule injection from test/temp sandboxes or when explicitly disabled
const tmpRoot = resolve(tmpdir()).toLowerCase();
const isTempDataDir = paths.dataDir.toLowerCase().startsWith(tmpRoot + sep) || paths.dataDir.toLowerCase() === tmpRoot;
const disableCdp = process.env.AGY_STEPCODE_DISABLE_CDP === '1' || isTempDataDir;
if (!disableCdp) {
  cdpInjector.start();
}

// Watch active client PIDs; exit cleanly when dataDir disappears, lock changes owner, or all clients exit.
const clientWatchTimer = setInterval(() => {
  if (shuttingDown) return;
  try {
    if (!existsSync(paths.dataDir)) {
      void shutdown(0);
      return;
    }

    const curLock = readJsonSafeSync(paths.lockFile, null);
    if (!sameOwner(curLock, identity)) {
      void shutdown(0);
      return;
    }

    const files = existsSync(paths.clientsDir)
      ? readdirSync(paths.clientsDir).filter((f) => f.endsWith('.json'))
      : [];
    let liveClients = 0;
    for (const f of files) {
      const full = join(paths.clientsDir, f);
      const rec = readJsonSafeSync(full, null);
      if (rec?.pid && isProcessAlive(rec.pid)) {
        liveClients++;
        sawClientRegistration = true;
      } else {
        try { rmSync(full, { force: true }); } catch {}
      }
    }

    const unattended = liveClients === 0 && (sawClientRegistration || Date.now() - bootTime > 25000);
    if (unattended) {
      if (hub.runner.jobs.size === 0) { void shutdown(0); return; }
      if (!hub.draining) { hub.draining = true; hub.drainDeadline = Date.now() + graceMs; }
      if (Date.now() >= hub.drainDeadline) { void shutdown(0); return; }
    } else { hub.draining = false; hub.drainDeadline = null; }
    publishLease();
  } catch {
    // ignore transient watch error
  }
}, Math.max(50, Math.min(1000, Math.floor(graceMs / 4) || 50)));
clientWatchTimer.unref?.();

console.error(`[agy-stepcode-bridge] Hub listening at ${httpBridge.baseUrl}`);
