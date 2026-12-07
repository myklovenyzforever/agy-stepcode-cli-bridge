/**
 * @fileoverview Single-leader Control Hub daemon hosting StepCodeBridgeHub, HttpBridgeServer, and CDP capsule injector.
 */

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

function recoverStaleLock() {
  const guard = paths.lockFile + '.recovery.tmp';
  let fd;
  try {
    fd = openSync(guard, 'wx', 0o600);
    writeFileSync(fd, JSON.stringify({ pid: process.pid }));
    // A second contender may already have replaced the stale lock we just observed.
    const owner = readJsonSafeSync(paths.lockFile);
    const stamp = statSync(paths.lockFile, { throwIfNoEntry: false });
    if (!stamp || isProcessAlive(owner?.pid) || (!owner && Date.now() - stamp.mtimeMs < 2500)) return;
    rmSync(paths.lockFile, { force: true });
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    const stamp = statSync(guard, { throwIfNoEntry: false });
    if (stamp && Date.now() - stamp.mtimeMs > 2500 && !isProcessAlive(readJsonSafeSync(guard)?.pid)) {
      rmSync(guard, { force: true });
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
  } finally {
    if (fd !== undefined) { closeSync(fd); rmSync(guard, { force: true }); }
  }
}

function acquireLeaderLockSync() {
  const payload = JSON.stringify({ pid: process.pid, startedAt: Date.now() });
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
      if (existing?.pid && existing.pid !== process.pid && isProcessAlive(existing.pid)) {
        // Another live daemon owns hub.lock (maybe still warming up httpBridge); wait briefly or exit cleanly
        const lease = readJsonSafeSync(paths.leaseFile, null);
        if (lease?.pid === existing.pid && lease?.port && lease?.token) {
          console.error(`[agy-stepcode-bridge] Control Hub already running (pid=${existing.pid}, port=${lease.port}).`);
          return false;
        }
        // Sleep synchronously ~150ms via Atomics.wait before rechecking
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
        continue;
      }
      // Guard against deleting a brand-new 0-byte 'wx' lock while its owner is writing the PID
      if (!existing) {
        try {
          if (Date.now() - statSync(paths.lockFile).mtimeMs < 2500) {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
            continue;
          }
        } catch {
          // ignore
        }
      }
      recoverStaleLock();
    }
  }
  const existing = readJsonSafeSync(paths.lockFile, null);
  if (existing?.pid && existing.pid !== process.pid && isProcessAlive(existing.pid)) {
    return false;
  }
  throw new Error('Unable to acquire exclusive Hub lock.');
}

if (!acquireLeaderLockSync()) {
  process.exit(0);
}

const hub = new StepCodeBridgeHub({ dataDir: DATA_DIR });
let sawClientRegistration = readdirSync(paths.clientsDir).some((name) =>
  name.endsWith('.json') && isProcessAlive(readJsonSafeSync(join(paths.clientsDir, name))?.pid));
const bootTime = Date.now();

let cdpInjector = null;
const httpBridge = new HttpBridgeServer({
  hub,
  onSettingsChanged: () => {
    void cdpInjector?.syncNow().catch(() => {});
  },
  onClientHeartbeat: (info) => {
    if (info?.pid) {
      sawClientRegistration = true;
    }
  },
});

cdpInjector = new CdpCapsuleInjector({ hub, httpBridge });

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
    if (curLease?.pid === process.pid) rmSync(paths.leaseFile, { force: true });
    const curLock = readJsonSafeSync(paths.lockFile, null);
    if (curLock?.pid === process.pid) rmSync(paths.lockFile, { force: true });
  } catch {
    // ignore
  }
  process.exit(code);
}

process.on('SIGINT', () => void shutdown(0));
process.on('SIGTERM', () => void shutdown(0));

await httpBridge.start();
writeJsonAtomicSync(paths.leaseFile, {
  pid: process.pid,
  port: httpBridge.port,
  token: httpBridge.token,
  url: httpBridge.baseUrl,
  startedAt: bootTime,
  updatedAt: Date.now(),
});

// Warm models/quota asynchronously in background
void hub.warmMetadata({ force: true }).catch(() => {});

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
    if (curLock?.pid && curLock.pid !== process.pid && isProcessAlive(curLock.pid)) {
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

    // Refresh lease timestamp
    writeJsonAtomicSync(paths.leaseFile, {
      pid: process.pid,
      port: httpBridge.port,
      token: httpBridge.token,
      url: httpBridge.baseUrl,
      startedAt: bootTime,
      updatedAt: Date.now(),
    });

    const uptimeMs = Date.now() - bootTime;
    if ((sawClientRegistration && liveClients === 0) || (!sawClientRegistration && uptimeMs > 25_000 && liveClients === 0)) {
      void shutdown(0);
    }
  } catch {
    // ignore transient watch error
  }
}, 3000);
clientWatchTimer.unref?.();

console.error(`[agy-stepcode-bridge] Hub listening at ${httpBridge.baseUrl}`);
