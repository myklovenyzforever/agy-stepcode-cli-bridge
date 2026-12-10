import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { diagnoseOwner, isCompatibleHubVersion, sameOwner } from '../mcp/hub-client.mjs';
import { panelRoutes } from './helpers/panel.mjs';
import { join } from 'node:path';
import { AGENT_AUTO, resolveBridgeDataDir, getBridgePaths, PLUGIN_ROOT } from '../lib/paths.mjs';
import { readFileSlice } from '../lib/file-tools.mjs';
import { resolveStepCodeLaunchSpec } from '../lib/stepcode-client.mjs';
import { fixture, createHub, temp, removeTemp, json, write, until, git } from './helpers/fixtures.mjs';

test('独立路径、两级 CLI 回退和超大 UTF-16LE 文件的准确行号', async (t) => {
  const root = temp();
  t.after(() => removeTemp(root));
  const home = join(root, 'cli');
  mkdirSync(join(home, 'bin'), { recursive: true });
  const exe = process.platform === 'win32' ? 'step.exe' : 'step';
  const bundled = join(home, 'bin', exe), pathExe = join(root, exe);
  for (const path of [bundled,pathExe]) writeFileSync(path, '', { mode: 0o700 });
  const env = { STEPCODE_HOME: home, PATH: root, STEPCODE_BIN: join(root, 'missing') };
  assert.equal(resolveStepCodeLaunchSpec(env).command, bundled);
  assert.equal(resolveStepCodeLaunchSpec({ PATH: root, STEPCODE_HOME: root }).command, pathExe);
  const script = join(root, 'entry.cjs');
  writeFileSync(script, '');
  assert.deepEqual(resolveStepCodeLaunchSpec({ ...env, STEPCODE_BIN: script }, ['--mode','rpc']),
    { command: process.execPath, resolvedPath: script, args: [script,'--mode','rpc'] });
  assert.equal(resolveBridgeDataDir({ ANTIGRAVITY_GEMINI_DIR: root }), join(root, 'antigravity', 'sidecar_data', 'agy-stepcode-bridge'));
  assert.equal(resolveBridgeDataDir({ AGY_STEPCODE_DATA_DIR: root }), root);
  const file = join(root, 'large.txt');
  // The code unit U+010A contains an LF byte without being a line separator.
  writeFileSync(file, '\uFEFF' + '\u010a'.repeat(8_500_000) + '\r\n末行🙂\n', 'utf16le');
  const slice = await readFileSlice(file, { startLine: 2, endLine: 3 });
  assert.equal(slice.totalLines, 3); assert.equal(slice.encoding, 'utf-16le');
  assert.equal(slice.content, '2: 末行🙂\n3: '); assert.equal(slice.hasMore, false);
});


function runnerFixture(t, options, setup) {
  const f = createHub(t, options, setup);
  const scope = { conversationId: 'runner-chat', cwd: f.work };
  f.hub.setConversationAccess({ ...scope, workspacePath: f.work, enabled: true });
  const start = (prompt, extra) => f.hub.startAndWaitJob({ ...scope, prompt, waitSec: 0, ...extra });
  const wait = (jobId, extra) => f.hub.waitJob(jobId, { ...scope, waitSec: 4, ...extra });
  const events = () => {
    const file = join(f.home, 'events.jsonl');
    return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  };
  async function held(prompt = '[hold]') {
    const { jobId } = await start(prompt);
    await until(() => events().some(e => e.op === 'stream-ready' && e.message === prompt), 'worker awaiting Steer');
    return jobId;
  }
  return { ...f, scope, start, wait, events, held };
}

test('Steer queues before acceptance, delivers once per requestId and distinguishes terminal jobs', async t => {
  const { home, start, wait, events } = runnerFixture(t);
  rmSync(join(home, 'ready'));
  const { jobId } = await start('[hold] [keep-running]');
  const send = (id, text) => wait(jobId, { requestId: id, steer: text, waitSec: 0 });
  assert.equal((await send('first', 'pre-start')).deliveryState, 'queued_for_start');
  assert.equal((await send('first', 'pre-start')).deliveryState, 'duplicate');
  writeFileSync(join(home, 'ready'), '');
  await until(() => events().some(e => e.op === 'steer'), 'queued delivery');
  assert.equal((await send('second', 'running')).deliveryState, 'delivered');
  assert.equal((await send('second', 'running')).deliveryState, 'duplicate');
  assert.equal(events().filter(e => e.op === 'steer').length, 2);
  assert.equal((await wait(jobId, { cancel: true })).status, 'cancelled');
  assert.equal((await send('third', 'late')).deliveryState, 'job_ended');
});

test('Git net delta compares dirty worktrees, untracked re-edits, reversions and index-only changes', async t => {
  const { held, wait, work } = runnerFixture(t);
  const put = (name, value) => writeFileSync(join(work, name), value + '\n');
  git(work, 'init', '-q');
  for (const name of ['untouched', 'reverted', 'index-only']) put(name, 'baseline');
  git(work, 'add', '.'); git(work, 'commit', '-qm', 'baseline');
  put('untouched', 'already dirty'); put('reverted', 'prior edit'); put('new-file', 'untracked baseline');
  const jobId = await held();
  put('reverted', 'baseline'); put('new-file', 'changed during task');
  put('index-only', 'staged edit'); git(work, 'add', 'index-only'); put('index-only', 'baseline');
  const result = await wait(jobId, { steer: 'finish', includeDiff: true });
  assert.equal(result.diffAttribution, 'observed', result.diffNote);
  const files = new Map(result.fileDiffs.map(f => [f.path, f]));
  assert.deepEqual([...files.keys()].sort(), ['index-only', 'new-file', 'reverted']);
  assert.equal(files.get('index-only').basis, 'index');
  assert.match(files.get('index-only').patch, /^\+staged edit$/m);
  assert.match(files.get('reverted').patch, /^-prior edit$/m);
  assert.match(files.get('new-file').patch, /^-untracked baseline$/m);
});

test('an unborn HEAD can gain multiple mid-task commits without losing the first commit', async t => {
  const { work, held, wait } = runnerFixture(t);
  git(work, 'init', '-q');
  const id = await held();
  for (const name of ['first', 'second']) {
    writeFileSync(join(work, name), name + '\n');
    git(work, 'add', name); git(work, 'commit', '-qm', name);
  }
  const result = await wait(id, { steer: 'done', includeDiff: true });
  assert.equal(result.diffAttribution, 'observed', result.diffNote);
  assert.deepEqual(result.fileDiffs.map(f => f.path).sort(), ['first', 'second']);
  for (const f of result.fileDiffs) assert.equal(f.added, 1);
});

for (const end of ['cancel', 'disconnect']) {
  test('bounded Git finalization after ' + end, async t => {
    const { work, held, wait } = runnerFixture(t);
    git(work, 'init', '-q');
    const id = await held('[hold] [' + end + ']');
    writeFileSync(join(work, 'within-window'), 'published before termination');
    writeFileSync(join(work, 'large.bin'), Buffer.alloc(300 * 1024));
    const start = performance.now();
    if (end === 'disconnect') await assert.rejects(wait(id, { steer: 'drop', waitSec: 0 }));
    const result = await wait(id, { cancel: end === 'cancel', includeDiff: true });
    assert.ok(performance.now() - start < 3500, 'abnormal capture must finish within a bounded interval');
    assert.equal(result.status, end === 'cancel' ? 'cancelled' : 'unknown_outcome');
    assert.equal(result.diffAttribution, 'incomplete');
    assert.ok(result.fileDiffs.find(f => f.path === 'large.bin')?.truncated);
    assert.match(result.fileDiffs.find(f => f.path === 'within-window').patch, /published before termination/);
    writeFileSync(join(work, 'after-terminal'), 'late edit');
    assert.deepEqual((await wait(id)).changedFiles, result.changedFiles);
  });
}

test('mutating RPC timeout retires a worker and reuse verifies actual session identity', async t => {
  const { hub, work, env } = createHub(t, { maxWorkers: 1 });
  env.STEP_TEST_TIMEOUT_COMMAND = 'set_model';
  const pool = hub.pool, a = await pool.acquire(work);
  await assert.rejects(a.request('set_model', {}, 35), { errorCode: 'RPC_TIMEOUT' });
  assert.equal(a.retired, true);
  pool.release(a);
  const b = await pool.acquire(work);
  assert.notEqual(b, a);
  const original = await b.prepareSession();
  pool.release(b);
  const reused = await pool.acquire(work);
  assert.equal(reused, b);
  const next = await reused.prepareSession();
  assert.notEqual(next.sessionId, original.sessionId);
  assert.equal((await reused.prepareSession({ threadId: original.sessionId, sessionFile: original.sessionFile })).sessionId, original.sessionId);
  await assert.rejects(reused.prepareSession({ threadId: 'different-thread', sessionFile: original.sessionFile }), { errorCode: 'SESSION_IDENTITY_MISMATCH' });
  assert.equal(reused.retired, true);
});

test('protocol silence probe retires a dead stream, supplies recovery and releases the thread locks', async t => {
  const { start, wait, hub, events } = runnerFixture(t, { protocolSilenceMs: 60, probeTimeoutMs: 80 });
  const first = await start('[hold] [silent]', { sessionKey: 'session' });
  const terminal = await wait(first.jobId);
  assert.equal(terminal.status, 'unknown_outcome', terminal.error);
  assert.equal(terminal.diffAttribution, 'unattributable');
  assert.deepEqual([terminal.recovery.threadId, terminal.recovery.action], [terminal.threadId, 'preview']);
  assert.ok(events().filter(e => e.op === 'get_state').length >= 2);
  const resumed = await start('resume', { sessionKey: 'session', threadId: terminal.threadId, waitSec: 4 });
  assert.equal(resumed.status, 'completed', resumed.error);
  assert.equal(resumed.threadId, terminal.threadId);
  assert.equal(hub.runner.locks.size, 0);
});

test('stream phases preserve the first response latency and finalization declines cancellation', async t => {
  const { start, wait, hub } = runnerFixture(t);
  const phases = [], update = hub.store.updateActiveJob.bind(hub.store);
  const finalizing = new Promise(resolve => {
    t.mock.method(hub.store, 'updateActiveJob', (id, patch) => {
      const value = update(id, patch);
      if (patch.phase) phases.push(patch.phase);
      if (patch.phase === 'finalizing') resolve(id);
      return value;
    });
  });
  const { jobId } = await start('[phase]');
  await Promise.race([finalizing, hub.runner.jobs.get(jobId).done]);
  assert.equal(phases.at(-1), 'finalizing');
  const done = await wait(jobId, { cancel: true, includeFullOutput: true });
  assert.equal(done.cancelAccepted, false);
  assert.equal(done.status, 'completed');
  assert.ok(done.ttftMs > 0 && done.ttftMs <= done.durationSec * 1000);
  const expected = ['connecting', 'starting_thread', 'running_turn', 'thinking', 'responding', 'running_tool', 'finalizing'];
  assert.deepEqual([...new Set(phases.filter(p => expected.includes(p)))], expected);
  assert.ok(done.response.startsWith('完成') && done.response.includes('[phase]'));
  assert.ok(done.recentSteps.some(s => s.toolName === 'read' && s.status === 'done'));
});

test('resumed turns use message fallback and per-turn accounting, then compact, fork and close independently', async t => {
  const { start, hub, scope, events } = runnerFixture(t);
  const first = await start('first turn', { sessionKey: 'thread', waitSec: 4 });
  assert.equal(first.status, 'completed');
  const next = await start('[fallback]', { sessionKey: 'thread', waitSec: 4, includeFullOutput: true });
  assert.deepEqual([next.threadId, next.status], [first.threadId, 'completed']);
  assert.ok(next.response.endsWith('[fallback]'));
  assert.ok(events().some(e => e.op === 'get_last_assistant_text'));
  assert.deepEqual([next.tokenUsage.totalTokens, next.tokenUsage.usageScope, next.tokenUsage.costScope,
    next.tokenUsage.cost, next.tokenUsage.contextUsage.tokens], [16, 'turn_delta', 'turn', 0.1, 32]);
  const manage = (action, threadId = first.threadId) => hub.manageThread({ ...scope, action, threadId });
  assert.equal((await manage('compact')).compacted, true);
  const fork = await manage('fork');
  assert.notEqual(fork.threadId, first.threadId);
  assert.equal(fork.forkedFrom, first.threadId);
  assert.deepEqual((await manage('read', fork.threadId)).messages, (await manage('read')).messages);
  assert.equal((await manage('close', fork.threadId)).closed, true);
  assert.deepEqual((await manage('list')).threads.map(s => s.threadId), [first.threadId]);
  assert.equal((await start('[failure]', { waitSec: 4 })).status, 'failed');
});

test('workspace-relative slices and attachments share paths, byte limits and invalidatable strided offsets', async t => {
  const { hub, work, scope, start, events } = runnerFixture(t);
  const name = '数据 & lines.txt', file = join(work, name);
  const lines = Array.from({ length: 6000 }, (_, i) => '测量🙂' + (i + 1));
  writeFileSync(file, '\uFEFF' + lines.join('\r\n'), 'utf16le');
  const slice = options => hub.readFileSlice({ conversationId: scope.conversationId, path: name, ...options });
  const sample = await open(file);
  const handles = Object.getPrototypeOf(sample), read = handles.read;
  await sample.close();
  const positions = [];
  const instrument = t.mock.method(handles, 'read', function (...args) {
    positions.push(args[3]);
    return read.apply(this, args);
  });
  const cold = await slice({ startLine: 5679, endLine: 5681 });
  assert.equal(cold.resolvedRoot, work);
  assert.equal(cold.encoding, 'utf-16le');
  assert.equal(cold.content, '5679: 测量🙂5679\n5680: 测量🙂5680\n5681: 测量🙂5681');
  assert.ok(positions.includes(0));
  positions.length = 0;
  assert.equal((await slice({ startLine: 5679, endLine: 5681 })).content, cold.content);
  assert.ok(positions.length > 0 && positions.every(p => p > cold.sizeBytes / 2), 'warm reads seek near the requested lines');
  instrument.mock.restore();
  lines.unshift('first');
  writeFileSync(file, '\uFEFF' + lines.join('\r\n'), 'utf16le');
  assert.equal((await slice({ startLine: 5680, endLine: 5680 })).content, '5680: 测量🙂5679');
  const job = await start('review file', { files: [{ path: name, startLine: 5680, endLine: 5680 }, 'missing.txt'], waitSec: 4 });
  assert.equal(job.status, 'completed', job.error);
  assert.ok(events().some(e => e.message?.includes('5680: 测量🙂5679') && e.message.includes(file)));
  assert.ok(events().some(e => e.message?.includes(join(work, 'missing.txt')) && e.message.includes('resolvedRoot=' + work)));
  const attachment = hub.getJobDetail(job.jobId).files[0];
  assert.deepEqual([attachment.path, attachment.resolvedRoot], [cold.path, cold.resolvedRoot]);
  await assert.rejects(slice({ path: 'missing' }), err => err.details?.resolvedRoot === work);
  writeFileSync(file, '🙂中文abcdef\nnext');
  for (let budget = 0; budget <= 15; budget++) {
    const result = await slice({ startLine: 1, endLine: 1, maxBytes: budget });
    assert.ok(Buffer.byteLength(result.content) <= budget);
    assert.ok('1: 🙂中文abcdef'.startsWith(result.content));
    assert.equal(result.truncatedByBytes, true);
  }
});


function mcpPeer(f) {
  const child = spawn(process.execPath, [join(PLUGIN_ROOT, 'mcp/server.mjs')], {
    cwd: f.work, env: f.env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
  });
  const closed = once(child, 'close');
  const waiting = new Map();
  let tail = '', seq = 0;
  child.stdout.setEncoding('utf8').on('data', data => {
    const lines = (tail + data).split('\n');
    tail = lines.pop();
    for (const line of lines.filter(Boolean)) {
      const msg = JSON.parse(line), reply = waiting.get(msg.id);
      waiting.delete(msg.id);
      if (msg.error) reply.reject(new Error(msg.error.message));
      else reply.resolve(msg.result);
    }
  });
  child.once('exit', () => { for (const call of waiting.values()) call.reject(new Error('MCP stopped')); });
  function rpc(method, params) {
    return new Promise((resolve, reject) => {
      const id = ++seq;
      waiting.set(id, { resolve, reject });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  const call = (name, args) => rpc('tools/call', { name, arguments: args });
  async function ok(name, args) {
    const result = await call(name, args);
    assert.ok(!result.isError, result.content[0].text);
    return result;
  }
  return { rpc, call, ok, async close() { if (!child.stdin.writableEnded) child.stdin.end(); await closed; } };
}

test('stdio MCP, Sidecar and authenticated daemon agree on v2, compact dispatch, selective retrieval and draining', { timeout: 24000 }, async t => {
  const f = fixture(), files = getBridgePaths(f.data);
  f.env.AGY_STEPCODE_DRAIN_GRACE_MS = '6500';
  const scope = { conversationId: 'mcp-chat', cwd: f.work };
  const stale = { pid: process.pid, instanceId: 'old-instance', bootGen: 1, processBirth: 'old-birth' };
  const peers = [];
  const attach = () => { const peer = mcpPeer(f); peers.push(peer); return peer; };
  let lease;
  async function api(path, { body, method = 'GET' } = {}) {
    const result = await fetch(lease.url + path, { method, headers: { 'X-Bridge-Token': lease.token, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body), signal: AbortSignal.timeout(5000) });
    return { status: result.status, data: await result.json() };
  }
  t.after(async () => {
    try {
      await Promise.all(peers.map(p => p.close()));
      if (lease && existsSync(files.lockFile)) await until(() => !existsSync(files.lockFile), 'owned daemon shutdown', 9000);
    } finally { removeTemp(f.root); }
  });
  write(files.lockFile, stale);
  assert.equal((await diagnoseOwner(null, stale)).reason, 'pid_reused');
  git(f.work, 'init', '-q');
  const peer = attach();
  const version = (await peer.rpc('initialize', {})).serverInfo.version;
  assert.equal(version, '2.2.1');
  assert.equal(isCompatibleHubVersion('2.0.1'), true);
  assert.equal(isCompatibleHubVersion('2.2.0'), true);
  assert.equal(isCompatibleHubVersion('2.9.9', 2), true);
  assert.equal(isCompatibleHubVersion('1.6.1'), false);
  assert.equal(isCompatibleHubVersion('3.0.0', 3), false);
  for (const manifest of ['package.json', 'plugin.json']) assert.equal(json(join(PLUGIN_ROOT, manifest)).version, version);
  const tools = (await peer.rpc('tools/list', {})).tools;
  assert.deepEqual(tools.map(v => v.name).sort(), ['models', 'read_slice', 'run', 'sessions', 'ui', 'wait'].map(s => 'stepcode_' + s));
  const compact = (await peer.ok('stepcode_models', scope)).structuredContent;
  assert.equal(compact.stepcodeAccess.enabled, false);
  for (const field of ['models', 'providersSummary', 'diagnostics']) assert.equal(field in compact, false);
  lease = json(files.leaseFile);
  const lock = json(files.lockFile);
  assert.ok(lease.processBirth && lease.instanceId && lease.bootGen > stale.bootGen);
  assert.equal(sameOwner(lease, lock), true);
  for (const field of ['instanceId', 'bootGen', 'processBirth']) assert.equal(sameOwner(lease, { ...lock, [field]: 'changed' }), false);
  const owner = await diagnoseOwner(lease, lock);
  assert.equal(owner.reason, 'owner_verified');
  assert.equal(owner.ping.protocolVersion, 2);
  assert.equal(owner.ping.processBirth, lock.processBirth);
  assert.equal((await diagnoseOwner({ ...lease, processBirth: 'another-process' }, lock)).reason, 'lock_identity_mismatch');
  assert.equal((await fetch(lease.url + '/api/state')).status, 401);
  const sidecar = panelRoutes(async (path, options) => (await api(path, options)).data);
  assert.deepEqual(await sidecar.get('GET /api/capability')(scope), compact);
  const full = (await peer.ok('stepcode_models', { ...scope, compact: false })).structuredContent;
  assert.ok(full.models.some(m => m.fullId === 'stepfun/step-5'));
  assert.ok(full.providersSummary.length >= 2);
  assert.equal((await peer.call('stepcode_run', { ...scope, prompt: 'blocked' })).structuredContent.errorCode, 'STEPCODE_DISABLED');
  await sidecar.get('POST /api/access')({ ...scope, workspacePath: f.work, enabled: true });
  await sidecar.get('POST /api/settings')({ ...scope, conversationState: { model: AGENT_AUTO, reasoningEffort: AGENT_AUTO,
    autoMaxReasoningEffort: 'high', sandbox: 'full-access' } });
  const run = await peer.ok('stepcode_run', { ...scope, prompt: '[large] [untracked]', reasoningEffort: 'max', waitSec: 4 });
  const job = run.structuredContent;
  assert.equal(job.status, 'completed', job.error);
  assert.deepEqual([job.selectionSource, job.reasoningEffort, job.autoSelected.cappedFrom], ['agent_auto', 'high', 'max']);
  assert.deepEqual([job.outputLength, job.hasFullOutput, job.hasFullDiff], [60000, true, true]);
  assert.ok(Buffer.byteLength(JSON.stringify(run)) < 10000);
  assert.ok(!('response' in job) && !('fileDiffs' in job));
  const request = { ...scope, jobId: job.jobId, waitSec: 0 };
  const output = await peer.ok('stepcode_wait', { ...request, includeFullOutput: true });
  assert.equal(output.structuredContent.response, '0123456789'.repeat(6000));
  assert.ok(output.content[0].text.length < 2000 && !('fileDiffs' in output.structuredContent));
  const diff = await peer.ok('stepcode_wait', { ...request, includeDiff: true });
  assert.equal(diff.structuredContent.fileDiffs[0].path, 'untracked.txt');
  assert.ok(diff.structuredContent.fileDiffs[0].patch.includes('x'.repeat(9000)));
  assert.ok(diff.content[0].text.length < 2000 && !('response' in diff.structuredContent));
  const detail = await sidecar.get('GET /api/job')({ ...scope, id: job.jobId, includeDiff: 1 });
  assert.deepEqual(detail.job.fileDiffs, diff.structuredContent.fileDiffs);
  assert.deepEqual(await sidecar.get('GET /api/job')({ ...scope, id: job.jobId, sinceRevision: detail.revision }),
    { ok: true, unchanged: true, revision: detail.revision });

  const active = (await peer.ok('stepcode_run', { ...scope, prompt: '[hold]', waitSec: 0 })).structuredContent;
  await peer.close();
  const draining = () => existsSync(files.leaseFile) && json(files.leaseFile).draining && json(files.leaseFile);
  const firstDrain = await until(draining, 'clientless active job draining');
  assert.equal(firstDrain.activeJobs, 1);
  assert.equal((await api('/api/run', { method: 'POST', body: { ...scope, prompt: 'late' } })).data.errorCode, 'HUB_DRAINING');
  const again = attach();
  assert.equal((await again.ok('stepcode_ui', scope)).structuredContent.hubPid, lease.pid);
  assert.equal(json(files.leaseFile).draining, false);
  assert.equal(json(files.leaseFile).instanceId, lease.instanceId);
  await again.close();
  const finalDrain = await until(draining, 'draining after reattach');
  const finished = await api('/api/wait', { method: 'POST', body: { ...scope, jobId: active.jobId, steer: 'finish naturally', waitSec: 4 } });
  assert.equal(finished.data.status, 'completed');
  await until(() => !existsSync(files.lockFile) && !existsSync(files.leaseFile), 'natural early exit');
  assert.ok(Date.now() < finalDrain.drainDeadline);
});

