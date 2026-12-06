import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { getBridgePaths, PLUGIN_ROOT, REASONING_EFFORTS, resolveBridgeDataDir } from '../lib/paths.mjs';
import { fetchStepCodeQuota, readLocalCatalog, resolveStepCodeLaunchSpec, StepCodeClientPool, updateProviderConfig } from '../lib/stepcode-client.mjs';
import { readFileSlice } from '../lib/file-tools.mjs';
import { LoopbackSocket } from '../lib/cdp-socket.mjs';

const json = (file) => JSON.parse(readFileSync(file, 'utf8'));
const write = (file, data) => writeFileSync(file, JSON.stringify(data, null, 2));
const temp = () => mkdtempSync(join(tmpdir(), 'agy-stepcode-test-'));
function removeTemp(dir) {
  assert.equal(dirname(resolve(dir)).toLowerCase(), resolve(tmpdir()).toLowerCase());
  assert.match(relative(tmpdir(), dir), /^agy-stepcode-test-[\w-]+$/);
  rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
}

async function until(fn, timeout = 12_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await delay(30);
  }
  throw new Error('等待模拟事件超时');
}

function mcpPeer(env, cwd) {
  const proc = spawn(process.execPath, [join(PLUGIN_ROOT, 'mcp/server.mjs')], {
    env, cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let seq = 0, buf = '', stderr = '';
  const waiting = new Map();
  proc.stdout.setEncoding('utf8');
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (s) => { stderr += s; });
  proc.stdout.on('data', (chunk) => {
    const frames = (buf + chunk).split('\n');
    buf = frames.pop();
    for (const frame of frames) {
      if (!frame) continue;
      const msg = JSON.parse(frame);
      const waiter = waiting.get(msg.id);
      assert.ok(waiter, 'MCP must correlate every response');
      waiting.delete(msg.id);
      waiter.resolve(msg.result);
    }
  });
  const closed = new Promise((done) => proc.once('close', done));
  proc.once('exit', () => { for (const w of waiting.values()) w.reject(new Error('MCP exited')); });
  function rpc(method, params) {
    const id = ++seq;
    return new Promise((resolveCall, reject) => {
      waiting.set(id, { resolve: resolveCall, reject });
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  const tool = (name, args = {}) => rpc('tools/call', { name, arguments: args });
  async function ok(name, args) {
    const r = await tool(name, args);
    assert.ok(!r.isError, r.content[0].text);
    assert.deepEqual(JSON.parse(r.content[0].text), r.structuredContent);
    return r.structuredContent;
  }
  return { rpc, tool, ok, stderr: () => stderr, async close() { proc.stdin.end(); await closed; } };
}

test('MCP、Sidecar HTTP 与单例 Hub 使用隔离的 StepCode RPC 和费用端点', { timeout: 100_000 }, async (t) => {
  const root = temp(), home = join(root, 'stepcode'), work = join(root, 'workspace'), data = join(root, 'data');
  for (const dir of [home, work, data]) mkdirSync(dir);
  const exe = join(root, 'step mock.mjs');
  copyFileSync(fileURLToPath(new URL('./mock-step.mjs', import.meta.url)), exe);
  const privateValues = Array.from({ length: 5 }, () => randomBytes(24).toString('hex'));
  const [secret, secondary, envKey, identity, rotated] = privateValues;
  const contact = randomUUID() + String.fromCharCode(64) + randomUUID() + '.invalid';
  privateValues.push(contact);
  function checkPrivate(value) {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    for (const v of privateValues) assert.ok(!text.includes(v), 'private value in public output');
    assert.ok(!/"(?:apiKey|username|email)"\s*:/.test(text), 'private property in public output');
  }
  let unlimited = false, requests = 0, received, paths = [];
  const costs = createServer((req, res) => {
    requests++; received = req.headers.authorization; paths.push(req.url);
    res.setHeader('Content-Type', 'application/json');
    const summary = { username: identity, email: contact, used: '10.0001', total: 100, total_calls: 7, total_tokens: 91,
      cost_currency: 'CNY', period_key: 'month', cache_read_tokens: 9, reasoning_tokens: 4, unlimited };
    res.end(JSON.stringify({ code: 200, data: {
      ...(unlimited ? {} : { usage_summary: summary }), budget_pool_usages: [{ ...summary, pool_name: 'team' }],
    } }));
  });
  await new Promise((done) => costs.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${costs.address().port}`, baseUrl = origin + '/v1';
  const env = { ...process.env, STEPCODE_HOME: home, STEPCODE_BIN: exe, STEP_API_KEY: envKey,
    AGY_STEPCODE_DATA_DIR: data, AGY_STEPCODE_DISABLE_CDP: '1', STEP_TEST_HOME: home, STEP_TEST_PRIVATE: secret };
  const cfg = join(home, 'config.toml'), modelsFile = join(home, 'models.json'), authFile = join(home, 'auth.json');
  writeFileSync(cfg, '\uFEFFdefaultProvider = "stepfun"\r\ndefaultModel = "stepfun/step-5" # selected\r\ndefaultThinkingLevel = "max"\r\npermissionPreset = "default"\r\napprovalMode = "auto"\r\n[extensions.demo]\r\ndefaultModel = "keep"\r\n');
  const levels = { off: 'off', minimal: null, low: 'low', medium: null, high: 'high', xhigh: 'xhigh', max: 'max' };
  write(modelsFile, { extra: { sentinel: 7 }, providers: {
    stepfun: { name: 'StepFun', api: 'openai-completions', baseUrl, apiKey: secret, headers: { extra: 'preserve' }, models: [
      { id: 'stepfun/step-5', name: 'Step 5', contextWindow: 131072, maxTokens: 10000, input: ['text','image'], thinkingLevelMap: levels },
      { id: 'small', reasoning: false },
    ] }, other: { api: 'openai-responses', baseUrl, models: [{ id: 'small', thinkingLevelMap: { high: 'high' } }] },
  } });
  write(authFile, { stepfun: { type: 'api_key', key: secondary, username: identity, email: contact }, other: { extra: true } });
  writeFileSync(join(work, 'sample.txt'), 'alpha\nbeta\n丙\ndelta');
  const files = getBridgePaths(data);
  write(files.lockFile, { pid: -1, startedAt: 0 });
  const peer = mcpPeer(env, work), other = mcpPeer(env, work);
  const cid = randomUUID(), blocked = randomUUID();
  const events = () => {
    const f = join(home, 'events.jsonl');
    return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).flatMap((s) => { try { return [JSON.parse(s)]; } catch { return []; } }) : [];
  };
  let lease;
  t.after(async () => {
    writeFileSync(join(home, 'ready'), '');
    await Promise.all([peer.close(), other.close()]);
    try {
      await until(() => !existsSync(files.lockFile), 8000);
    } finally {
      await new Promise((done) => costs.close(done));
      removeTemp(root);
    }
  });
  async function api(route, body, acceptError = false) {
    const res = await fetch(`http://127.0.0.1:${lease.port}${route}`, {
      method: body === undefined ? 'GET' : 'POST', headers: { 'X-Bridge-Token': lease.token, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const payload = await res.json();
    checkPrivate(payload);
    if (!acceptError) assert.ok(res.ok, JSON.stringify(payload));
    return payload;
  }

  await t.test('服务发现与冷启动期间的模型目录、费用和 OFF 硬开关', async () => {
    const [a,b] = await Promise.all([peer.rpc('initialize', { protocolVersion: '2025-03-26' }), other.rpc('initialize', {})]);
    assert.equal(a.serverInfo.version, '1.0.0'); assert.equal(b.serverInfo.name, 'agy-stepcode-bridge');
    const { tools } = await peer.rpc('tools/list');
    assert.deepEqual(tools.map((v) => v.name).sort(), ['models','read_slice','run','sessions','ui','wait'].map((v) => 'stepcode_' + v));
    assert.deepEqual(tools.find((v) => v.name === 'stepcode_run').inputSchema.properties.reasoningEffort.enum, REASONING_EFFORTS);
    lease = await until(() => existsSync(files.leaseFile) && json(files.leaseFile));
    const [ui1,ui2] = await Promise.all([peer.ok('stepcode_ui', { conversationId: cid }), other.ok('stepcode_ui', { conversationId: blocked })]);
    assert.equal(ui1.hubPid, ui2.hubPid); assert.equal(ui1.hubPid, json(files.lockFile).pid);
    assert.equal(ui1.sidecarLink, 'sidecar://agy-stepcode-bridge/panel/');
    assert.equal(ui1.stepcodeAccess.enabled, false);
    const catalog = await peer.ok('stepcode_models', { conversationId: cid, forceRefresh: true });
    checkPrivate(catalog);
    const m = catalog.models.find((m) => m.fullId === 'stepfun/step-5');
    assert.equal(m.id, 'step-5'); assert.equal(m.defaultModel, true); assert.equal(m.maxTokens, 10000);
    assert.deepEqual(m.inputModalities, ['text','image']); assert.deepEqual(m.supportedReasoningEfforts, ['off','low','high','xhigh','max']);
    assert.equal(catalog.effectiveDefaults.reasoningEffort, 'max');
    assert.equal(catalog.configDefaults.permissionPreset, 'default'); assert.equal(catalog.configDefaults.approvalMode, 'auto');
    assert.equal(catalog.quota.remaining, 89.9999); assert.equal(catalog.quota.primary.remainingPercent, 90);
    assert.equal(catalog.quota.primary.usedPercent, 10); assert.equal(catalog.quota.totalCalls, 7); assert.equal(catalog.quota.reasoningTokens, 4);
    assert.equal(catalog.providerConfig.hasApiKey, true); assert.equal(catalog.providerConfig.maskedApiKey, secret.slice(0,6) + '...' + secret.slice(-4));
    assert.equal(received, 'Bearer ' + secret); assert.ok(paths.every((p) => p === '/desk/v2/open/cost'));
    const count = requests;
    await api('/api/state?conversationId=' + cid);
    await peer.ok('stepcode_models', { conversationId: cid });
    assert.equal(requests, count);
    for (const [name, extra] of [['run',{ prompt: 'review', cwd: work }],['sessions',{ action: 'list' }],['read_slice',{ path: join(work, 'sample.txt') }]]) {
      const r = await peer.tool('stepcode_' + name, { conversationId: cid, ...extra });
      assert.ok(r.isError); assert.match(r.content[0].text, /STEPCODE_DISABLED.*StepCode Bridge/);
    }
    const unauth = await fetch(lease.url + '/api/state'); assert.equal(unauth.status, 401);
    await api('/api/access', { conversationId: cid, enabled: true });
    assert.equal((await peer.ok('stepcode_models', { conversationId: blocked })).stepcodeAccess.enabled, false);
    writeFileSync(join(home, 'ready'), '');
    await until(async () => (await api('/api/models')).models.some((v) => v.id === 'rpc-only'));
  });

  let thread;
  await t.test('文件附件、最高思考档、LF 流式事件、扩展授权与会话统计', async () => {
    const result = await peer.ok('stepcode_run', { conversationId: cid, cwd: work, mode: 'code', prompt: 'inspect', model: 'small', reasoningEffort: 'low',
      files: [{ path: 'sample.txt', startLine: 2, endLine: 3, focus: 'target' }], sessionKey: 'review-session', waitSec: 8 });
    assert.equal(result.status, 'completed'); assert.equal(result.model, 'step-5'); assert.equal(result.reasoningEffort, 'max');
    assert.match(result.response, /完成\u2028step-5 max/); assert.match(result.response, /2: beta\n3: 丙/); assert.doesNotMatch(result.response, /1: alpha/);
    assert.equal(result.tokenUsage.totalTokens, 16); assert.equal(result.tokenUsage.cost, 0.1); assert.equal(result.tokenUsage.contextUsage.tokens, 16);
    thread = result.threadId;
    const record = json(files.threadsFile)[thread];
    assert.equal(record.cwd, work); assert.ok(existsSync(record.sessionFile));
    const event = events().find((e) => e.op === 'stream-ready' && e.file === record.sessionFile);
    assert.equal(event.confirmed, true); assert.equal(event.answer, 'Allow once');
    const launch = events().find((e) => e.op === 'launch' && e.pid === event.pid);
    assert.deepEqual(launch.flags, ['--mode','rpc','--include-live-events','--no-update-check','--approve','--cwd',work,'--approval-mode','auto','--non-interactive-approval','allow']);
    assert.equal(launch.preset, 'full-access'); assert.equal(launch.approval, 'auto'); assert.equal(launch.nonInteractive, 'allow');
    const detail = (await api('/api/job?id=' + result.jobId)).job;
    assert.ok(detail.steps.some((s) => s.label === 'read' && s.detail === 'done'));
    assert.equal(detail.reasoningBuffer, '已检查');
    await api('/api/settings', { conversationId: cid, conversationState: { model: 'other/small', reasoningEffort: 'max' } });
    const cost = await peer.ok('stepcode_models', { conversationId: cid, forceRefresh: true });
    assert.equal(cost.providerConfig.provider, 'other'); assert.equal(received, 'Bearer ' + envKey);
    const review = await peer.ok('stepcode_run', { conversationId: cid, prompt: '[fallback]', cwd: work, mode: 'review', sandbox: 'danger-full-access' });
    assert.equal(review.reasoningEffort, 'high'); assert.equal(review.model, 'other/small'); assert.equal(review.sandbox, 'read-only'); assert.match(review.response, /完成/);
    const readEvent = events().find((e) => e.op === 'stream-ready' && e.message === '[fallback]');
    assert.equal(readEvent.confirmed, false); assert.ok(readEvent.cancelled); assert.equal(readEvent.model.provider, 'other');
    const ro = events().find((e) => e.op === 'launch' && e.pid === readEvent.pid);
    assert.deepEqual(ro.flags, ['--mode','rpc','--include-live-events','--no-update-check','--cwd',work,'--tools','read,grep,find,ls','--approval-mode','auto','--non-interactive-approval','deny']);
    await api('/api/settings', { conversationId: cid, conversationState: { model: null, reasoningEffort: null } });
    const forced = await peer.ok('stepcode_run', { conversationId: cid, prompt: 'override', cwd: work, forceModel: true, model: 'small', reasoningEffort: 'low', sandbox: 'read-only' });
    assert.equal(forced.reasoningEffort, 'off'); assert.equal(forced.model, 'small');
  });

  await t.test('并行任务隔离、前台分段等待、steer、clear_queue 与 abort', async () => {
    const run = (tag) => peer.ok('stepcode_run', { conversationId: cid, prompt: '[hold] ' + tag, cwd: work, waitSec: 0 });
    const [a,b] = await Promise.all([run('first'), run('second')]);
    assert.equal(a.status, 'running'); assert.equal(b.status, 'running'); assert.notEqual(a.jobId, b.jobId);
    await until(() => events().filter((e) => e.op === 'stream-ready' && e.message.startsWith('[hold]')).length === 2);
    const held = events().filter((e) => e.op === 'stream-ready' && e.message.startsWith('[hold]'));
    assert.notEqual(held[0].pid, held[1].pid); assert.notEqual(held[0].file, held[1].file);
    const live = await peer.ok('stepcode_wait', { conversationId: cid, jobId: a.jobId, waitSec: 0 });
    assert.equal(live.status, 'running'); assert.match(live.livePreview, /流\u2028式\u2029示例/);
    assert.equal(live.reasoningPreview, '检查中');
    const [steered,cancelled] = await Promise.all([
      peer.ok('stepcode_wait', { conversationId: cid, jobId: a.jobId, steer: '继续检查', waitSec: 6 }),
      other.ok('stepcode_wait', { conversationId: cid, jobId: b.jobId, cancel: true, waitSec: 6 }),
    ]);
    assert.equal(steered.status, 'completed'); assert.equal(steered.response, '收到 继续检查'); assert.equal(cancelled.status, 'cancelled');
    const ops = events().filter((e) => e.pid === held.find((h) => h.message.endsWith('second')).pid).map((e) => e.op);
    assert.equal(ops[ops.indexOf('abort') - 1], 'clear_queue');
  });

  if (spawnSync('git', ['--version'], { windowsHide: true }).status === 0) {
    await t.test('代码任务记录已跟踪文件的实际 Git 补丁', async () => {
      for (const args of [['init','--quiet'],['add','--','sample.txt']]) {
        assert.equal(spawnSync('git', args, { cwd: work, windowsHide: true }).status, 0);
      }
      const out = await peer.ok('stepcode_run', { conversationId: cid, cwd: work, prompt: '[edit]', waitSec: 10 });
      assert.equal(out.status, 'completed');
      const { job } = await api('/api/job?id=' + out.jobId);
      assert.ok(job.changedFiles.some((f) => f.path === 'sample.txt'));
      assert.match(job.diffText, /^\+updated by StepCode$/m);
      assert.match(job.responseText, /完成/);
    });
  }

  await t.test('切片读取、会话续接与管理、终态错误及持久化隐私', async () => {
    const call = (action, extra = {}) => peer.ok('stepcode_sessions', { conversationId: cid, action, ...extra });
    const r = await peer.ok('stepcode_read_slice', { path: join(work, 'sample.txt'), conversationId: cid, startLine: 2, endLine: 2 });
    assert.equal(r.content, '2: beta'); assert.ok(r.hasMore);
    assert.ok((await peer.tool('stepcode_read_slice', { path: modelsFile, conversationId: cid })).isError);
    assert.ok((await call('list')).threads.some((item) => item.threadId === thread));
    assert.equal((await peer.ok('stepcode_run', { conversationId: cid, cwd: work, sessionKey: 'review-session', mode: 'ask', prompt: 'second turn' })).threadId, thread);
    const read = await call('read', { threadId: thread });
    assert.equal(read.messages.filter((m) => m.role === 'user').length, 2);
    assert.ok((await call('compact', { threadId: thread })).compacted);
    const fork = await call('fork', { threadId: thread });
    assert.notEqual(fork.threadId, thread); assert.ok((await call('close', { threadId: fork.threadId })).closed);
    assert.ok(!(await call('list')).threads.some((v) => v.threadId === fork.threadId));
    for (const label of ['[failure]', '[error]', '[private]']) {
      const result = await peer.ok('stepcode_run', { conversationId: cid, cwd: work, prompt: label, mode: 'ask' });
      assert.equal(result.status, label === '[private]' ? 'completed' : 'failed');
      checkPrivate(result); checkPrivate(readFileSync(result.fullResponseFile, 'utf8'));
    }
    checkPrivate(await api('/api/state?conversationId=' + cid));
    checkPrivate(await peer.ok('stepcode_models', { conversationId: cid }));
    function checkDir(dir) {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const f = join(dir, e.name);
        if (e.isDirectory()) checkDir(f); else checkPrivate(readFileSync(f, 'utf8'));
      }
    }
    checkDir(data); checkPrivate(peer.stderr()); checkPrivate(other.stderr());
  });

  await t.test('原子更新 provider 配置、保留字段、默认值同步和即时费用刷新', async () => {
    const active = await peer.ok('stepcode_run', { conversationId: cid, cwd: work, prompt: '[hold] while-configuring', waitSec: 0 });
    await until(() => events().some((e) => e.op === 'stream-ready' && e.message.endsWith('while-configuring')));
    const changed = await api('/api/provider-config', { provider: 'other', modelId: 'step-5', baseUrl, apiKey: rotated, costApiUrl: origin + '/custom/cost' });
    assert.equal(changed.providerConfig.provider, 'other'); assert.equal(changed.providerConfig.maskedApiKey, rotated.slice(0,6) + '...' + rotated.slice(-4));
    const ongoing = await peer.ok('stepcode_wait', { conversationId: cid, jobId: active.jobId, steer: '结束旧任务', waitSec: 5 });
    assert.equal(ongoing.response, '收到 结束旧任务');
    const doc = json(modelsFile);
    assert.equal(doc.providers.other.apiKey, rotated); assert.equal(doc.providers.other.api, 'openai-responses');
    assert.equal(doc.providers.stepfun.headers.extra, 'preserve'); assert.equal(doc.extra.sentinel, 7);
    assert.equal(doc.providers.other.models.find((v) => v.id === 'step-5').thinkingLevelMap.max, 'max');
    assert.equal(json(authFile).other.key, rotated); assert.ok(json(authFile).other.extra);
    for (const f of [modelsFile,authFile,cfg]) assert.notEqual(readFileSync(f)[0], 0xef);
    assert.match(readFileSync(cfg,'utf8'), /defaultModel = "step-5" # selected/);
    assert.match(readFileSync(cfg,'utf8'), /\[extensions\.demo\]\r\ndefaultModel = "keep"/);
    unlimited = true;
    const state = await api('/api/refresh', { conversationId: cid });
    assert.equal(state.quota.primary.label, 'Unlimited'); assert.equal(state.quota.used, 10.0001); assert.equal(state.quota.poolName, 'team');
    assert.equal(received, 'Bearer ' + rotated); assert.equal(paths.at(-1), '/custom/cost');
    await api('/api/provider-config', { provider: 'other', modelId: 'step-5', apiKey: '', baseUrl, costApiUrl: '' });
    assert.equal(json(modelsFile).providers.other.apiKey, rotated); assert.equal(json(authFile).other.key, rotated);
    const newRun = await peer.ok('stepcode_run', { conversationId: cid, cwd: work, prompt: 'fresh-config' });
    const fresh = events().find((e) => e.op === 'stream-ready' && e.message === 'fresh-config');
    assert.equal(fresh.model.provider, 'other'); assert.equal(newRun.reasoningEffort, 'max');
    assert.ok(!events().some((e) => e.pid === fresh.pid && e.op === 'stream-ready' && e.message !== 'fresh-config'));
    await api('/api/settings', { conversationId: cid, conversationState: { reasoningEffort: 'low' } });
    await api('/api/sync-config', { conversationId: cid });
    assert.match(readFileSync(cfg, 'utf8'), /defaultThinkingLevel = "low"/);
    await api('/api/access', { defaultStepCodeEnabled: true });
    assert.equal((await peer.ok('stepcode_models', { conversationId: randomUUID() })).stepcodeAccess.enabled, true);
    assert.equal((await peer.ok('stepcode_models', { conversationId: blocked })).stepcodeAccess.enabled, false);
  });

  await t.test('对话关闭中止活跃任务并拦截跨对话追加指令', async () => {
    const a = await peer.ok('stepcode_run', { conversationId: cid, cwd: work, prompt: '[hold] off-switch', waitSec: 0 });
    await until(() => events().some((e) => e.op === 'stream-ready' && e.message.endsWith('off-switch')));
    const wrong = await peer.tool('stepcode_wait', { jobId: a.jobId, conversationId: blocked, steer: 'unreachable' });
    assert.ok(wrong.isError); assert.match(wrong.content[0].text, /STEPCODE_DISABLED/);
    await api('/api/access', { conversationId: cid, enabled: false });
    await until(async () => (await api('/api/job?id=' + a.jobId)).job.status === 'cancelled');
    const disabled = await peer.tool('stepcode_wait', { jobId: a.jobId, conversationId: cid });
    assert.ok(disabled.isError); assert.match(disabled.content[0].text, /STEPCODE_DISABLED/);
  });
});

test('独立路径、两级 CLI 回退和超大 UTF-16LE 文件的准确行号', (t) => {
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
  const slice = readFileSlice(file, { startLine: 2, endLine: 3 });
  assert.equal(slice.totalLines, 3); assert.equal(slice.encoding, 'utf-16le');
  assert.equal(slice.content, '2: 末行🙂\n3: '); assert.equal(slice.hasMore, false);
});

test('密钥来源优先级、费用缓存与官方端点的静默 404', async (t) => {
  const home = temp();
  t.after(() => removeTemp(home));
  const [fromAuth, fromEnv] = [randomBytes(20).toString('hex'), randomBytes(20).toString('hex')];
  write(join(home, 'auth.json'), { stepfun: { key: fromAuth } });
  const env = { STEPCODE_HOME: home, STEP_API_KEY: fromEnv };
  const local = readLocalCatalog({ home, env });
  let count = 0;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    count++;
    assert.equal(init.headers.Authorization, 'Bearer ' + fromAuth);
    assert.equal(url.pathname, '/desk/v2/open/cost');
    assert.equal(init.redirect, 'error');
    return new Response('', { status: 404 });
  });
  const cache = {};
  assert.deepEqual(await fetchStepCodeQuota({ local, cache }), { available: false });
  assert.deepEqual(await fetchStepCodeQuota({ local, cache }), { available: false });
  assert.equal(count, 1);
  await fetchStepCodeQuota({ local, cache, forceRefresh: true });
  assert.equal(count, 2);
  const explicit = await fetchStepCodeQuota({ local, settings: { costApiUrl: 'http://localhost/desk/v2/open/cost' }, cache });
  assert.match(explicit.error, /404/);
  write(join(home, 'auth.json'), {});
  assert.equal(readLocalCatalog({ home, env }).apiKey, fromEnv);
  write(join(home, 'models.json'), { providers: { stepfun: { apiKey: '$STEP_API_KEY' } } });
  assert.equal(readLocalCatalog({ home, env }).apiKey, fromEnv);
});

test('worker 池保留三个空闲进程，二十分钟后回收', async (t) => {
  const root = temp(), exe = join(root, 'step.mjs');
  copyFileSync(new URL('./mock-step.mjs', import.meta.url), exe);
  writeFileSync(join(root, 'ready'), '');
  const env = { ...process.env, STEPCODE_BIN: exe, STEPCODE_HOME: root, STEP_TEST_HOME: root };
  const pool = new StepCodeClientPool({ env });
  t.after(async () => { await pool.close(); removeTemp(root); });
  const workers = await Promise.all(Array.from({ length: 4 }, () => pool.acquire(root, 'read-only')));
  assert.equal(new Set(workers).size, 4);
  for (const worker of workers) pool.release(worker);
  assert.equal(pool.diagnostics.workerCount, 3);
  const reused = await pool.acquire(root, 'read-only');
  assert.ok(workers.includes(reused));
  pool.release(reused);
  for (const worker of pool.workers) worker.lastUsed = Date.now() - 20 * 60_000;
  pool.evict(); assert.equal(pool.diagnostics.workerCount, 0);
});

test('配置写入失败整体回滚，TOML 多行值和子表原样保留', (t) => {
  const home = temp();
  t.after(() => removeTemp(home));
  const toml = join(home, 'config.toml'), models = join(home, 'models.json'), auth = join(home, 'auth.json');
  const banner = "banner = '''\n[example]\ndefaultModel = \"untouched\"\n'''\nitems = [\n  [1, 2],\n]\n";
  const table = '[extensions.example]\ndefaultProvider = "nested"\n';
  const initial = banner + "'defaultModel' = 'stepfun/step-5' # selected\n" + table;
  writeFileSync(toml, initial);
  write(models, { providers: {} });
  const input = { provider: 'custom', baseUrl: 'http://localhost/v1', apiKey: randomBytes(20).toString('hex') };
  assert.throws(() => updateProviderConfig(input, { home, onCommit() { throw new Error('simulated write failure'); } }), /simulated/);
  assert.equal(readFileSync(toml, 'utf8'), initial);
  assert.deepEqual(json(models), { providers: {} });
  assert.ok(!existsSync(auth));
  updateProviderConfig(input, { home });
  const saved = readFileSync(toml, 'utf8');
  assert.ok(saved.startsWith(banner)); assert.ok(saved.endsWith(table));
  assert.match(saved, /'defaultModel' = "step-5" # selected/);
  assert.equal(readLocalCatalog({ home, env: {} }).config.defaultProvider, 'custom');
});

test('宿主多次布局时胶囊停靠位置稳定', () => {
  let mutations = 0, tick, titlebar;
  class Element {
    constructor(id) { this.id = id; this.children = []; this.style = {}; }
    get firstElementChild() { return this.children[0] || null; }
    get lastElementChild() { return this.children.at(-1) || null; }
    get nextElementSibling() {
      const group = this.parentElement?.children || [];
      return group[group.indexOf(this) + 1] || null;
    }
    get previousElementSibling() {
      const group = this.parentElement?.children || [];
      return group[group.indexOf(this) - 1] || null;
    }
    querySelector(selector) {
      return selector.includes('shrink-0') ? this.lastElementChild : this.children.find((e) => '#' + e.id === selector) || null;
    }
    querySelectorAll() { return this.children.filter((e) => e.textContent); }
    remove() {
      if (this.parentElement) this.parentElement.children.splice(this.parentElement.children.indexOf(this), 1);
      this.parentElement = null;
    }
    insertBefore(item, ref) {
      assert.notEqual(item, ref);
      item.remove();
      const index = ref ? this.children.indexOf(ref) : this.children.length;
      assert.ok(index >= 0);
      this.children.splice(index, 0, item); item.parentElement = this; mutations++;
    }
    appendChild(item) { this.insertBefore(item, null); }
    attachShadow() {
      const content = { innerHTML: '', firstChild: true, addEventListener() {} };
      this.shadowRoot = { getElementById: () => content };
      return this.shadowRoot;
    }
  }
  const body = new Element('body'), group = new Element('actions'), composer = new Element('composer');
  const codex = new Element('agy-codex-bridge-capsule'), usage = new Element('ag-usage-monitor-capsule');
  titlebar = new Element('titlebar');
  titlebar.appendChild(new Element('left')); titlebar.appendChild(group);
  group.appendChild(usage); group.insertBefore(codex, usage);
  const editor = new Element('editor'), auto = new Element('auto'), second = new Element('second');
  editor.getBoundingClientRect = () => ({ width: 300, height: 60 });
  auto.textContent = 'Auto'; second.textContent = 'Other';
  composer.appendChild(editor); composer.appendChild(auto); composer.appendChild(second);
  const document = { body, getElementById: () => null, createElement: () => new Element(),
    querySelector: () => titlebar, querySelectorAll: () => [editor] };
  const window = { location: { pathname: '/c/test' }, addEventListener() {}, removeEventListener() {} };
  vm.runInNewContext(readFileSync(join(PLUGIN_ROOT,'sidecars/panel/overlay-client.js'),'utf8'),
    { window, document, setInterval(fn) { tick = fn; return 1; }, clearInterval() {} });
  const plugin = window.__AGYStepCodeBridgeOverlay;
  const capsule = group.firstElementChild;
  assert.equal(capsule.id, 'agy-stepcode-bridge-capsule');
  function stable(container, expected) {
    const before = mutations;
    tick(); tick();
    assert.equal(mutations, before); assert.deepEqual(container.children, expected);
  }
  stable(group, [capsule,codex,usage]);
  usage.remove(); tick(); stable(group, [codex,capsule]);
  codex.remove(); tick(); stable(group, [capsule]);
  const initial = plugin.getState();
  const state = { ...initial, settings: { capsuleDockMode: 'composer', uiTheme: 'dark' }, quota: { available: true, unlimited: true } };
  composer.insertBefore(codex, auto);
  plugin.updateState(state);
  stable(composer, [editor,capsule,codex,auto,second]);
  assert.match(capsule.shadowRoot.getElementById('root').innerHTML, /step-5 · max/);
  assert.match(capsule.shadowRoot.getElementById('root').innerHTML, /UNL/);
  titlebar = null; plugin.updateState({ ...state, settings: { capsuleDockMode: 'dual' } });
  assert.equal(capsule.parentElement, body); assert.match(capsule.style.cssText, /right:\s*330px/);
  plugin.dispose(); assert.equal(capsule.parentElement, null);
});

test('早期 Node 20 的回环 CDP 传输支持分片文本和掩码帧', { timeout: 4000 }, async (t) => {
  const server = createServer();
  const upgraded = once(server, 'upgrade');
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const client = new LoopbackSocket(`ws://127.0.0.1:${server.address().port}/page`);
  const opened = once(client, 'open');
  const [req, socket] = await upgraded;
  t.after(async () => { client.close(); socket.destroy(); await new Promise((done) => server.close(done)); });
  const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  await opened;
  const received = once(client, 'message');
  socket.write(Buffer.from([1, 2, 65, 66, 128, 2, 67, 68]));
  assert.equal((await received)[0].data, 'ABCD');
  const data = 'x'.repeat(300);
  client.send(data);
  const chunks = [];
  let total = 0;
  while (total < 308) { const [chunk] = await once(socket, 'data'); chunks.push(chunk); total += chunk.length; }
  const frame = Buffer.concat(chunks);
  assert.equal(frame[0], 129); assert.equal(frame[1], 254); assert.equal(frame.readUInt16BE(2), 300);
  const mask = frame.subarray(4, 8);
  assert.equal(Buffer.from(frame.subarray(8).map((v,i) => v ^ mask[i % 4])).toString(), data);
});
