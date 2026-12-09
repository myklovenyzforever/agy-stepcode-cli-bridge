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
import { runInNewContext } from 'node:vm';
import { AGENT_AUTO, AUTO_MAX_REASONING_EFFORTS, DEFAULT_AUTO_MAX_REASONING_EFFORT, getBridgePaths, PLUGIN_ROOT, REASONING_EFFORTS, resolveBridgeDataDir, STEP5_SWEET_SPOT_EFFORT } from '../lib/paths.mjs';
import { fetchStepCodeQuota, normalizeBaseUrl, readLocalCatalog, resolveStepCodeLaunchSpec, StepCodeClientPool, updateProviderConfig } from '../lib/stepcode-client.mjs';
import { estimateOutputTokens, JobRunner, normalizeTokenUsage, OutputSpeedTracker } from '../lib/job-runner.mjs';
import { BridgeStore, normalizeSettings } from '../lib/store.mjs';
import { StepCodeBridgeHub } from '../lib/hub-service.mjs';
import { readFileSlice } from '../lib/file-tools.mjs';
import { LoopbackSocket } from '../lib/cdp-socket.mjs';
import { CdpCapsuleInjector } from '../lib/cdp-injector.mjs';
import { HttpBridgeServer } from '../lib/http-bridge.mjs';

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
  let unlimited = false, used = '10.0001', requests = 0, received, paths = [];
  let modelsStatus = 200, costStatus = 200;
  const modelRequests = [];
  const costs = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/v1/models') {
      modelRequests.push({ method: req.method, authorization: req.headers.authorization });
      res.statusCode = modelsStatus;
      res.end(JSON.stringify({ data: [
        { id: 'step-5', apiKey: secret, username: identity, email: contact },
        { id: 'other/small' },
      ], ...(modelsStatus === 200 ? {} : { error: [secret, identity, contact].join(' ') }) }));
      return;
    }
    requests++; received = req.headers.authorization; paths.push(req.url);
    res.statusCode = costStatus;
    const summary = { username: identity, email: contact, used, total: 100, total_calls: 7, total_tokens: 91,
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
    assert.equal(a.serverInfo.version, '1.6.1'); assert.equal(b.serverInfo.name, 'agy-stepcode-bridge');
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
    const cold = await api('/api/test-connection', { conversationId: blocked });
    assert.equal(cold.ok, true);
    assert.equal(cold.cliFound, true);
    assert.equal(cold.rpcConnected, false);
    assert.equal(cold.quota.provider, cold.provider);
    writeFileSync(join(home, 'ready'), '');
    await until(async () => (await api('/api/models')).models.some((v) => v.id === 'rpc-only'));
  });

  await t.test('关闭对话开关时，胶囊点击仍能绕过费用缓存，从 90% 刷新为 88%', async (t) => {
    const { context, byId, load } = createCapsuleWindow();
    context.location.pathname = '/c/' + blocked;
    const overlay = load();
    const initial = await api('/api/state?conversationId=' + blocked);
    overlay.updateState({ ...overlay.getState(), quota: initial.quota, stepcodeAccess: initial.stepcodeAccess });
    const injector = new CdpCapsuleInjector({
      hub: { privacy: { text: (s) => s } },
      httpBridge: { dispatchApi: (method, path, query, body) => api(path, body) },
    });
    connectCapsuleWindow(injector, context);
    t.after(() => injector.dispose());
    t.after(() => { used = '10.0001'; });
    const deliver = t.mock.method(overlay, 'deliverRpcResponses');
    const timeout = t.mock.method(context, 'setTimeout');
    const shadow = byId('agy-stepcode-bridge-capsule').shadowRoot;
    const root = shadow.getElementById('root');
    assert.match(root.innerHTML, /○ 关[\s\S]*余 90%/);
    const before = requests;
    used = '12';
    assert.equal((await api('/api/state?conversationId=' + blocked)).quota.primary.remainingPercent, 90);
    const button = shadow.getElementById('cap-refresh');
    button.click();
    button.click();
    const queue = context.window.__AGYStepCodeBridgeConfig.rpcQueue;
    assert.deepEqual(Array.from(queue, ({ method, path, body }) => [method, path, body.conversationId]), [
      ['POST', '/api/refresh', blocked],
    ]);
    assert.match(root.innerHTML, /pill-refresh is-spinning/);
    assert.ok(shadow.getElementById('cap-refresh').disabled);
    assert.equal(timeout.mock.calls[0].arguments[1], 12_000);
    await injector._drainRpcQueues();
    assert.equal(requests, before + 1);
    assert.equal(paths.at(-1), '/desk/v2/open/cost');
    const [reply] = deliver.mock.calls[0].arguments[0];
    assert.equal(reply.ok, true);
    assert.deepEqual(Object.keys(reply.data).sort(), ['configDefaults', 'effectiveDefaults', 'quota']);
    checkPrivate(reply);
    assert.equal(overlay.getState().effectiveDefaults.model, reply.data.effectiveDefaults.model);
    assert.equal(overlay.getState().configDefaults.defaultThinkingLevel, reply.data.configDefaults.defaultThinkingLevel);
    assert.match(root.innerHTML, /○ 关[\s\S]*余 88%/);
    assert.equal(shadow.getElementById('cap-refresh').disabled, false);
  });

  await t.test('连接测试检查当前服务商的模型列表与额度，支持费用接口回退，报告鉴权失败', async (t) => {
    t.after(() => { modelsStatus = 200; costStatus = 200; used = '10.0001'; });
    const previousQuotaRequests = requests;
    const previousStateChecks = events().filter((event) => event.op === 'get_state').length;
    used = '12';
    const connected = await api('/api/test-connection', { conversationId: cid });
    assert.deepEqual(modelRequests.at(-1), { method: 'GET', authorization: 'Bearer ' + secret });
    assert.equal(received, 'Bearer ' + secret);
    assert.equal(requests, previousQuotaRequests + 1);
    assert.equal(connected.ok, true);
    assert.equal(connected.cliFound, true);
    assert.equal(connected.rpcConnected, true);
    assert.equal(connected.provider, 'stepfun');
    assert.equal(connected.model, 'step-5');
    assert.equal(connected.reasoningEffort, 'max');
    assert.equal(connected.modelListed, true);
    assert.ok(Number.isFinite(connected.apiLatencyMs) && connected.apiLatencyMs >= 0);
    assert.match(connected.message, /连接正常 · step-5 \/ max · \d+ms/);
    assert.equal(connected.quota.primary.remainingPercent, 88);
    assert.equal(connected.quota.provider, connected.provider);
    assert.equal(events().filter((event) => event.op === 'get_state').length, previousStateChecks + 1);

    await api('/api/settings', { conversationId: blocked, conversationState: { model: 'other/small', reasoningEffort: 'high' } });
    try {
      const otherProvider = await api('/api/test-connection', { conversationId: blocked });
      assert.equal(otherProvider.ok, true);
      assert.equal(otherProvider.provider, 'other');
      assert.equal(otherProvider.model, 'other/small');
      assert.equal(otherProvider.reasoningEffort, 'high');
      assert.equal(otherProvider.modelListed, true);
      assert.deepEqual(modelRequests.at(-1), { method: 'GET', authorization: 'Bearer ' + envKey });
      assert.equal(received, 'Bearer ' + envKey);
    } finally {
      await api('/api/settings', { conversationId: blocked, conversationState: { model: null, reasoningEffort: null } });
    }

    modelsStatus = 404;
    const fallback = await api('/api/test-connection', { conversationId: cid });
    assert.equal(fallback.ok, true);
    assert.equal(fallback.modelListed, null);
    assert.match(fallback.message, /费用接口验证/);
    assert.equal(fallback.quota.primary.remainingPercent, 88);
    costStatus = 403;
    const inaccessible = await api('/api/test-connection', { conversationId: cid });
    assert.equal(inaccessible.ok, false);
    assert.match(inaccessible.error, /HTTP 404.*HTTP 403/);
    costStatus = 200;
    modelsStatus = 401;
    const unauthorized = await api('/api/test-connection', { conversationId: cid });
    assert.equal(unauthorized.ok, false);
    assert.match(unauthorized.error, /鉴权失败.*HTTP 401/);
    assert.ok(paths.every((path) => path === '/desk/v2/open/cost'));
    assert.ok(!events().some((event) => event.op === 'prompt'));
  });

  await t.test('Gemini 智能选型通过 MCP 全链路返回来源与封顶', async () => {
    await api('/api/settings', { conversationId: cid, conversationState: {
      model: AGENT_AUTO, reasoningEffort: AGENT_AUTO, autoMaxReasoningEffort: 'high',
    } });
    try {
      const catalog = await peer.ok('stepcode_models', { conversationId: cid });
      assert.equal(catalog.effectiveDefaults.agentAutoModel, true);
      assert.equal(catalog.effectiveDefaults.agentAutoReasoningEffort, true);
      assert.equal(catalog.effectiveDefaults.maxAutoReasoningEffort, 'high');
      const smart = await peer.ok('stepcode_run', {
        conversationId: cid, cwd: work, mode: 'ask', prompt: 'smart auto', reasoningEffort: 'max', waitSec: 8,
      });
      assert.equal(smart.status, 'completed');
      assert.equal(smart.model, 'step-5');
      assert.equal(smart.reasoningEffort, 'high');
      assert.equal(smart.selectionSource, 'agent_auto');
      assert.deepEqual(smart.autoSelected, { model: true, effort: true, cappedFrom: 'max' });
      const monitor = await api(`/api/state?conversationId=${cid}&view=monitor`);
      assert.ok(monitor.conversationHistory.some((job) => job.jobId === smart.jobId
        && job.selectionSource === 'agent_auto' && job.autoSelected?.cappedFrom === 'max'));
    } finally {
      await api('/api/settings', { conversationId: cid, conversationState: { model: null, reasoningEffort: null, autoMaxReasoningEffort: null } });
    }
  });

  let thread;
  await t.test('文件附件、最高思考档、LF 流式事件、扩展授权与会话统计', async () => {
    const result = await peer.ok('stepcode_run', { conversationId: cid, cwd: work, mode: 'code', prompt: 'inspect', model: 'small', reasoningEffort: 'low',
      files: [{ path: 'sample.txt', startLine: 2, endLine: 3, focus: 'target' }], sessionKey: 'review-session', waitSec: 8 });
    assert.equal(result.status, 'completed'); assert.equal(result.model, 'step-5'); assert.equal(result.reasoningEffort, 'max');
    assert.match(result.response, /完成\u2028step-5 max/); assert.match(result.response, /2: beta\n3: 丙/); assert.doesNotMatch(result.response, /1: alpha/);
    assert.equal(result.tokenUsage.totalTokens, 16); assert.equal(result.tokenUsage.cost, 0.1); assert.equal(result.tokenUsage.contextUsage.tokens, 16);
    assert.equal(result.tokenUsage.costScope, 'turn');
    assert.equal(result.modelFullId, 'stepfun/step-5');
    assert.equal(result.tokenUsage.contextUsage.contextWindow, 1_000_000);
    assert.ok(Number.isFinite(result.ttftMs) && result.ttftMs >= 0);
    assert.equal(result.tokenUsage.totalInputTokens, 12); assert.equal(result.tokenUsage.cacheHitPercent, 0);
    assert.deepEqual(Object.keys(result.speed).sort(), ['avgTokPerSec', 'liveTokPerSec', 'peakTokPerSec']);
    assert.equal(result.speed.liveTokPerSec, 0); assert.ok(result.speed.avgTokPerSec > 0);
    thread = result.threadId;
    const record = json(files.threadsFile)[thread];
    assert.equal(record.cwd, work); assert.ok(existsSync(record.sessionFile));
    const event = events().find((e) => e.op === 'stream-ready' && e.file === record.sessionFile);
    assert.equal(event.confirmed, true); assert.equal(event.answer, 'Allow once');
    const launch = events().find((e) => e.op === 'launch' && e.pid === event.pid);
    assert.deepEqual(launch.flags, ['--mode','rpc','--include-live-events','--no-update-check','--approve','--cwd',work,'--approval-mode','auto','--non-interactive-approval','allow']);
    assert.equal(launch.preset, 'full-access'); assert.equal(launch.approval, 'auto'); assert.equal(launch.nonInteractive, 'allow');
    const detail = (await api('/api/job?id=' + result.jobId)).job;
    const readStep = detail.steps.find((s) => s.label === '读取文件 · sample.txt' && s.toolName === 'read' && s.detail === 'done');
    assert.equal(readStep?.stepId, 'tool-1');
    assert.equal(readStep.key, undefined);
    assert.equal(detail.reasoningBuffer, '已检查');
    assert.deepEqual(detail.speed, result.speed);
    assert.deepEqual(json(join(files.jobsDir, result.jobId + '.json')).speed, result.speed);
    await api('/api/settings', { conversationId: cid, conversationState: { model: 'other/small', reasoningEffort: 'max' } });
    const cost = await peer.ok('stepcode_models', { conversationId: cid, forceRefresh: true });
    assert.equal(cost.providerConfig.provider, 'other'); assert.equal(received, 'Bearer ' + envKey);
    assert.equal(cost.quota.provider, 'other');
    assert.ok(Number.isFinite(cost.quota.checkedAt));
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

  await t.test('真实 phase 推进、TTFT 与空 setStatus 过滤', async () => {
    const started = await peer.ok('stepcode_run', { conversationId: cid, cwd: work, prompt: '[phase]', waitSec: 0 });
    const phases = new Set();
    let detail;
    let sawCancelRejection = false;
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      detail = (await api(`/api/job?id=${started.jobId}`)).job;
      phases.add(detail.phase);
      if (detail.phase === 'thinking') assert.equal(detail.ttftMs, null);
      if (detail.phase === 'finalizing' && !sawCancelRejection) {
        const rejected = await api('/api/cancel', { conversationId: cid, jobId: started.jobId });
        assert.equal(rejected.cancelAccepted, false);
        assert.equal(rejected.cancelReason, null);
        sawCancelRejection = true;
      }
      if (detail.status !== 'running') break;
      await delay(10);
    }
    assert.equal(detail.status, 'completed');
    assert.ok(sawCancelRejection);
    for (const phase of ['running_turn', 'thinking', 'responding', 'running_tool', 'finalizing', 'completed']) {
      assert.ok(phases.has(phase), `missing phase ${phase}: ${[...phases].join(',')}`);
    }
    assert.ok(detail.ttftMs >= 50, `ttftMs=${detail.ttftMs}`);
    assert.ok(!detail.steps.some((step) => step.label === 'setStatus'));
    assert.ok(detail.steps.some((step) => step.toolName === 'read' && step.label.startsWith('读取文件')));
  });

  await t.test('并行任务隔离、前台分段等待、steer、clear_queue 与 abort', async () => {
    const run = (tag) => peer.ok('stepcode_run', { conversationId: cid, prompt: '[hold] ' + tag, cwd: work, waitSec: 0 });
    const [a,b] = await Promise.all([run('first'), run('second')]);
    assert.equal(a.status, 'running'); assert.equal(b.status, 'running'); assert.notEqual(a.jobId, b.jobId);
    await until(() => events().filter((e) => e.op === 'stream-ready' && e.message.startsWith('[hold]')).length === 2);
    const held = events().filter((e) => e.op === 'stream-ready' && e.message.startsWith('[hold]'));
    assert.notEqual(held[0].pid, held[1].pid); assert.notEqual(held[0].file, held[1].file);
    const isolatedUi = await other.ok('stepcode_ui', { conversationId: blocked });
    assert.deepEqual(isolatedUi.activeJobs, []);
    assert.equal(isolatedUi.otherActiveJobsCount, 2);
    const live = await peer.ok('stepcode_wait', { conversationId: cid, jobId: a.jobId, waitSec: 0 });
    assert.equal(live.status, 'running'); assert.match(live.livePreview, /流\u2028式\u2029示例/);
    assert.equal(live.reasoningPreview, '检查中');
    assert.deepEqual(Object.keys(live.speed).sort(), ['avgTokPerSec', 'liveTokPerSec', 'peakTokPerSec']);
    assert.ok(Number.isFinite(live.speed.liveTokPerSec));
    const [steered,cancelled] = await Promise.all([
      peer.ok('stepcode_wait', { conversationId: cid, jobId: a.jobId, steer: '继续检查', waitSec: 6 }),
      other.ok('stepcode_wait', { conversationId: cid, jobId: b.jobId, cancel: true, waitSec: 6 }),
    ]);
    assert.equal(steered.status, 'completed'); assert.equal(steered.response, '收到 继续检查'); assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.cancelAccepted, true);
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
      assert.ok(job.fileDiffs.some((file) => file.path === 'sample.txt' && file.added > 0 && file.patch.includes('updated by StepCode')));
      assert.match(job.responseText, /完成/);
      const stagedPrompt = '[hold] inspect staged change';
      const inProgress = await peer.ok('stepcode_run', { conversationId: cid, cwd: work, prompt: stagedPrompt, waitSec: 0 });
      await until(() => events().some((event) => event.op === 'stream-ready' && event.message === stagedPrompt));
      const trackedFile = join(work, 'sample.txt');
      writeFileSync(trackedFile, `${readFileSync(trackedFile, 'utf8')}\nstaged only\n`);
      assert.equal(spawnSync('git', ['add', '--', 'sample.txt'], { cwd: work, windowsHide: true }).status, 0);
      const staged = await peer.ok('stepcode_wait', { conversationId: cid, jobId: inProgress.jobId, steer: 'finish', waitSec: 8 });
      const stagedPatch = staged.fileDiffs.find((file) => file.path === 'sample.txt');
      assert.match((await api('/api/job?id=' + staged.jobId)).job.diffText, /^\+staged only$/m);
      assert.match(stagedPatch.patch, /^\+staged only$/m);
      assert.ok(stagedPatch.added > 0);
      const untracked = await peer.ok('stepcode_run', { conversationId: cid, cwd: work, prompt: '[untracked]', waitSec: 10 });
      const untrackedJob = (await api('/api/job?id=' + untracked.jobId)).job;
      const fileDiff = untrackedJob.fileDiffs.find((file) => file.path === 'untracked.txt');
      assert.ok(fileDiff);
      assert.equal(fileDiff.untracked, true);
      assert.equal(fileDiff.truncated, true);
      assert.equal(fileDiff.previewOnly, true);
      assert.match(fileDiff.patch, /\+xxxx/);
    });
  }

  await t.test('切片读取、会话续接与管理、终态错误及持久化隐私', async () => {
    const call = (action, extra = {}) => peer.ok('stepcode_sessions', { conversationId: cid, action, ...extra });
    const r = await peer.ok('stepcode_read_slice', { path: join(work, 'sample.txt'), conversationId: cid, startLine: 2, endLine: 2 });
    assert.equal(r.content, '2: beta'); assert.ok(r.hasMore);
    assert.ok((await peer.tool('stepcode_read_slice', { path: modelsFile, conversationId: cid })).isError);
    assert.ok((await call('list')).threads.some((item) => item.threadId === thread));
    const secondTurn = await peer.ok('stepcode_run', { conversationId: cid, cwd: work, sessionKey: 'review-session', mode: 'ask', prompt: 'second turn' });
    assert.equal(secondTurn.threadId, thread);
    assert.equal(secondTurn.tokenUsage.totalTokens, 16);
    assert.equal(secondTurn.tokenUsage.cost, 0.1);
    assert.equal(secondTurn.tokenUsage.costScope, 'turn');
    assert.equal(secondTurn.tokenUsage.contextUsage.tokens, 32);
    assert.equal(secondTurn.tokenUsage.contextUsage.contextWindow, 1_000_000);
    const read = await call('read', { threadId: thread });
    assert.equal(read.messages.filter((m) => m.role === 'user').length, 2);
    assert.ok((await call('compact', { threadId: thread })).compacted);
    const fork = await call('fork', { threadId: thread });
    assert.notEqual(fork.threadId, thread); assert.ok((await call('close', { threadId: fork.threadId })).closed);
    assert.ok(!(await call('list')).threads.some((v) => v.threadId === fork.threadId));
    const sessionKey = 'missing-session-test';
    const original = await peer.ok('stepcode_run', { conversationId: cid, cwd: work, sessionKey, mode: 'ask', prompt: 'create disposable thread' });
    const originalMeta = json(files.threadsFile)[original.threadId];
    assert.equal(dirname(originalMeta.sessionFile), home);
    rmSync(originalMeta.sessionFile);
    for (const binding of [{ sessionKey }, { threadId: original.threadId }]) {
      const failed = await peer.ok('stepcode_run', { conversationId: cid, cwd: work, ...binding, mode: 'ask', prompt: 'resume missing thread' });
      assert.equal(failed.status, 'failed');
      assert.match(failed.error, /原会话文件已丢失/);
    }
    const stillBound = Object.values(json(files.threadsFile)).filter((item) => item.sessionKey === sessionKey);
    assert.deepEqual(stillBound, [originalMeta]);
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

  await t.test('monitor 轻量状态跳过全盘历史分组', async () => {
    const monitor = await api(`/api/state?conversationId=${cid}&view=monitor`);
    assert.deepEqual(monitor.conversationGroups, []);
    assert.ok(monitor.history.length > 0);
    assert.ok(monitor.history.every((job) => job.conversationId === cid));
    const full = await api(`/api/state?conversationId=${cid}`);
    assert.ok(full.conversationGroups.length > 0);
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
    assert.equal(state.quota.provider, state.providerConfig.provider);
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

test('流式测速覆盖 toolcall_delta，并防尖峰、空闲归零、计算均速峰值', () => {
  assert.equal(estimateOutputTokens('你好abcd'), 3);
  const tracker = new OutputSpeedTracker();
  tracker.startMessage(0);
  const first = tracker.addDelta('hello', 0);
  assert.ok(first.liveTokPerSec > 0 && first.liveTokPerSec < 10);
  assert.equal(first.peakTokPerSec, 0);
  assert.equal(tracker.addDelta('你'.repeat(10), 100).peakTokPerSec, 0);
  assert.equal(tracker.addDelta('好'.repeat(10), 200).peakTokPerSec, 0);
  const peaked = tracker.addDelta('a'.repeat(40), 400);
  assert.ok(peaked.peakTokPerSec > 0);
  assert.equal(tracker.speed(3401).liveTokPerSec, 0);
  assert.equal(tracker.endMessage({ output: 120 }, 1000).avgTokPerSec, 120);
  assert.deepEqual(tracker.finish({ outputTokens: 999, durationMs: 5000, now: 1000 }), {
    liveTokPerSec: 0, avgTokPerSec: 120, peakTokPerSec: peaked.peakTokPerSec,
  });

  const estimated = new OutputSpeedTracker();
  estimated.startMessage(0);
  estimated.addDelta('a'.repeat(40), 0);
  estimated.endMessage({}, 400);
  assert.equal(estimated.finish({ durationMs: 9999, now: 400 }).avgTokPerSec, 25);

  const updates = [];
  const store = {
    touchActiveJob() {},
    updateActiveJob(_id, patch) { updates.push(patch); },
    appendLiveDelta() {},
    upsertStep() {},
  };
  const runner = new JobRunner({ store });
  const rt = { jobId: 'toolcall-speed', speedTracker: new OutputSpeedTracker() };
  runner.event(rt, { index: 0, live: '', thinking: '', finalText: '' }, {
    type: 'message_update', assistantMessageEvent: { type: 'toolcall_delta', delta: '{"path":"sample.txt"}' },
  });
  assert.ok(updates.some((patch) => patch.speed?.liveTokPerSec > 0));
});

test('Token 用量兼容 StepCode 分离口径与 OpenAI 包含口径', () => {
  const separated = normalizeTokenUsage({ input: 738388, cacheRead: 24478720, cacheWrite: 0, output: 80042, total: 25297150 });
  assert.equal(separated.inputTokens, 738388);
  assert.equal(separated.totalInputTokens, 25217108);
  assert.equal(separated.totalTokens, 25297150);
  assert.ok(Math.abs(separated.cacheHitPercent - 97.07187675922235) < 1e-9);

  const inclusive = normalizeTokenUsage({ input: 100, cacheRead: 80, cacheWrite: 0, output: 20, total: 120 });
  assert.equal(inclusive.totalInputTokens, 100);
  assert.equal(inclusive.cacheHitPercent, 80);

  const zero = normalizeTokenUsage({ input: 100, cacheRead: 0, output: 20, total: 120 });
  assert.equal(zero.cacheHitPercent, 0);

  const fallback = normalizeTokenUsage({ input: 100, cacheRead: 20, cacheWrite: 5, output: 10 });
  assert.equal(fallback.totalTokens, 135);
  assert.equal(fallback.totalInputTokens, 125);

  const full = normalizeTokenUsage({ input: 0, cacheRead: 100, output: 10, total: 110 });
  assert.equal(full.cacheHitPercent, 100);
});

test('缺少费用基线时单次零费用与会话累计费用分开记录', async (t) => {
  const root = temp();
  t.after(() => removeTemp(root));
  const store = new BridgeStore(root);
  const run = async (id, cost) => {
    let statsCalls = 0;
    const worker = {
      async prepareSession() { return { messageCount: 2 }; },
      async request(type) {
        if (type !== 'get_session_stats') return {};
        if (++statsCalls === 1) throw new Error('baseline unavailable');
        return { tokens: { input: 120, output: 40 }, cost: { total: 0.8, currency: 'CNY' } };
      },
      async prompt(_prompt, emit) {
        emit({ type: 'message_start', message: { role: 'assistant' } });
        emit({ type: 'message_end', message: {
          role: 'assistant', content: [{ type: 'text', text: 'answer' }], usage: { input: 12, output: 4, cost },
        } });
        emit({ type: 'agent_settled' });
        return {};
      },
    };
    const runner = new JobRunner({
      store, requireAccess() {},
      pool: { async acquire(_cwd, _tier, reserved) { reserved(worker); return worker; }, release() {} },
    });
    store.createJob({ jobId: id, cwd: root, prompt: 'inspect', sandbox: 'read-only' });
    await runner.execute({ jobId: id, cwd: root, sandbox: 'read-only', resolved: { provider: 'stepfun', modelId: 'step-5' },
      speedTracker: new OutputSpeedTracker(), queuedSteers: [] }, 'inspect');
    assert.equal(store.getJob(id).status, 'completed');
    return store.getJob(id).tokenUsage;
  };
  const cumulative = await run('cumulative-cost');
  assert.equal(cumulative.usageScope, 'turn');
  assert.equal(cumulative.cost, 0.8);
  assert.equal(cumulative.costScope, 'session');
  assert.equal(cumulative.costCurrency, 'CNY');
  const free = await run('free-turn', { total: 0, currency: 'CNY' });
  assert.equal(free.cost, 0);
  assert.equal(free.costScope, 'turn');
});

test('BridgeStore 空闲读取归零并持久化完成速度', (t) => {
  const root = temp();
  t.after(() => removeTemp(root));
  const store = new BridgeStore(root);
  store.createJob({ jobId: 'speed-job', prompt: 'speed', cwd: root, conversationId: 'conv-speed' });
  store.updateActiveJob('speed-job', {
    speed: { liveTokPerSec: 58.4, avgTokPerSec: 52, peakTokPerSec: 61.2 },
    lastStreamMono: Date.now() - 3001, genDurationMs: 1000,
  });
  assert.equal(store.getActiveJob('speed-job').speed.liveTokPerSec, 0);
  assert.equal(store.listActiveJobs()[0].speed.liveTokPerSec, 0);
  const archived = store.finishJob('speed-job', {
    status: 'completed', tokenUsage: { outputTokens: 120 },
    speed: { liveTokPerSec: 58.4, avgTokPerSec: 120, peakTokPerSec: 61.2 }, genDurationMs: 1000,
  });
  assert.deepEqual(archived.speed, { liveTokPerSec: 0, avgTokPerSec: 120, peakTokPerSec: 61.2 });
  assert.deepEqual(json(join(store.paths.jobsDir, 'speed-job.json')).speed, archived.speed);
  assert.deepEqual(store.listConversationHistory('conv-speed')[0].speed, archived.speed);
});

test('BridgeStore 归档异常时移出活跃任务并提供内存兜底', (t) => {
  const root = temp();
  t.after(() => removeTemp(root));
  const store = new BridgeStore(root);
  store.createJob({ jobId: 'fallback-job', prompt: 'fallback', cwd: root, conversationId: 'conv-fallback' });
  store._archiveJob = () => { throw new Error('simulated disk failure'); };
  const finished = store.finishJob('fallback-job', { status: 'completed', responseText: 'ok' });
  assert.equal(finished.archiveError, 'simulated disk failure');
  assert.equal(store.listActiveJobs().length, 0);
  assert.equal(store.getJob('fallback-job').status, 'completed');
  assert.ok(store.listHistory({ conversationId: 'conv-fallback' }).some((job) => job.jobId === 'fallback-job'));
  const pending = join(store.paths.jobsDir, 'fallback-job.json.pending');
  const otherPending = join(store.paths.jobsDir, 'other-job.json.pending');
  write(pending, finished);
  write(otherPending, { ...finished, jobId: 'other-job', conversationId: 'conv-other' });
  store.clearHistory({ conversationId: 'conv-fallback' });
  assert.equal(store.getJob('fallback-job'), null);
  assert.equal(existsSync(pending), false);
  assert.equal(existsSync(otherPending), true);
  store.clearHistory();
  assert.equal(existsSync(otherPending), false);
});

test('历史筛选兼容模型 fullId 并支持 Job/Thread ID 搜索', (t) => {
  const root = temp();
  t.after(() => removeTemp(root));
  const store = new BridgeStore(root);
  for (const [jobId, threadId, model] of [['job-a', 'thread-a', 'other/small'], ['job-b', 'thread-b', 'step-5']]) {
    store.createJob({ jobId, threadId, model, prompt: jobId, cwd: root, conversationId: 'conv-history' });
    store.finishJob(jobId, { status: 'completed', responseText: 'ok' });
  }
  assert.deepEqual(store.listHistory({ conversationId: 'conv-history', model: 'small' }).map((job) => job.jobId), ['job-a']);
  assert.deepEqual(store.listHistory({ conversationId: 'conv-history', search: 'thread-a' }).map((job) => job.jobId), ['job-a']);
  assert.deepEqual(store.listHistory({ conversationId: 'conv-history', search: 'job-b' }).map((job) => job.jobId), ['job-b']);
  store.createJob({ jobId: 'job-c', model: 'small', modelFullId: 'stepfun/small', prompt: 'same short ID', cwd: root, conversationId: 'conv-history' });
  store.finishJob('job-c', { status: 'completed', responseText: 'ok' });
  assert.deepEqual(store.listHistory({ conversationId: 'conv-history', model: 'other/small' }).map((job) => job.jobId), ['job-a']);
  assert.deepEqual(store.listHistory({ conversationId: 'conv-history', model: 'stepfun/small' }).map((job) => job.jobId), ['job-c']);
});

function createAutoSelectionHub(t) {
  const root = temp(), home = join(root, 'home'), data = join(root, 'data'), work = join(root, 'work');
  for (const dir of [home, data, work]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, 'config.toml'), 'defaultProvider = "stepfun"\ndefaultModel = "step-5"\ndefaultThinkingLevel = "max"\n');
  write(join(home, 'models.json'), { providers: {
    stepfun: { baseUrl: 'https://example.com/v1', models: [
      { id: 'step-5', thinkingLevelMap: { off: 'off', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' } },
      { id: 'small', reasoning: false },
    ] },
    step: { baseUrl: 'https://example.com/v1', models: [
      { id: 'step-3.5-flash-2603', thinkingLevelMap: { low: 'low', medium: 'medium', high: 'high' } },
    ] },
  } });
  const exe = join(root, 'step.mjs');
  writeFileSync(exe, '');
  const hub = new StepCodeBridgeHub({ dataDir: data, env: { STEPCODE_HOME: home, STEPCODE_BIN: exe, PATH: '' } });
  t.after(async () => { await hub.shutdown(); removeTemp(root); });
  return { hub, home, data, work, root };
}

test('新建对话预开启只认领全新对话，MCP/状态入口与 HTTP 兼容路径一致', async (t) => {
  const { hub } = createAutoSelectionHub(t);
  hub.warmMetadata = async () => ({});
  let settingsChanged = 0;
  const httpBridge = new HttpBridgeServer({ hub, onSettingsChanged: () => { settingsChanged++; } });
  const oldCid = 'pending-old-conversation';
  hub.store.setConversationPermission(oldCid, false);

  let result = await httpBridge.dispatchApi('POST', '/api/settings', {}, {
    conversationId: oldCid,
    access: { pendingNewConversation: true, enabled: true },
  });
  assert.equal(result.pendingNewConversationAccess, true);
  assert.equal(result.stepcodeAccess.scope, 'pending_new_conversation');
  assert.equal(hub.store.getSettings().defaultStepCodeEnabled, false);
  assert.deepEqual(hub.getPendingAccessView(), {
    enabled: true, conversationId: null, scope: 'pending_new_conversation',
    defaultStepCodeEnabled: false, pendingNewConversation: true,
  });
  assert.equal(settingsChanged, 1);

  hub.claimPendingNewConversationAccess(oldCid);
  assert.equal(hub.getPendingNewConversationAccess(), true, '老对话不得消费 pending');
  assert.equal(hub.store.getConversationState(oldCid).enabled, false, '老对话开关不得被覆盖');

  result = await hub.getModelsAndQuota({ conversationId: 'pending-mcp-first' });
  assert.equal(result.stepcodeAccess.enabled, true);
  assert.equal(hub.store.getConversationState('pending-mcp-first').enabled, true);
  assert.equal(hub.getPendingNewConversationAccess(), null, 'MCP 先到也必须原子消费 pending');

  result = await httpBridge.dispatchApi('POST', '/api/access', {}, {
    pendingNewConversation: true, enabled: true,
  });
  assert.equal(result.pendingNewConversationAccess, true);
  assert.equal(settingsChanged, 2);
  assert.equal(hub.requireAccess({ conversationId: 'pending-run-first' }).enabled, true);
  assert.equal(hub.store.getConversationState('pending-run-first').enabled, true);
  assert.equal(hub.getPendingNewConversationAccess(), null);

  await httpBridge.dispatchApi('POST', '/api/settings', {}, {
    access: { pendingNewConversation: true, enabled: true },
  });
  result = await hub.getState({ conversationId: 'pending-state-first', view: 'monitor' });
  assert.equal(result.stepcodeAccess.enabled, true);
  assert.equal(result.pendingNewConversationAccess, null);
  assert.equal(hub.store.getConversationState('pending-state-first').enabled, true);

  await httpBridge.dispatchApi('POST', '/api/access', {}, {
    pendingNewConversation: true, enabled: true,
  });
  result = await httpBridge.dispatchApi('POST', '/api/access', {}, {
    pendingNewConversation: true, enabled: false,
  });
  assert.equal(result.pendingNewConversationAccess, null);
  assert.equal(result.stepcodeAccess.enabled, false);
  assert.equal(settingsChanged, 5);
  await assert.rejects(
    async () => hub.requireAccess({ conversationId: 'pending-next-conversation' }),
    (err) => err.statusCode === 403,
  );
  await assert.rejects(
    httpBridge.dispatchApi('POST', '/api/access', {}, { pendingNewConversation: true, enabled: 'yes' }),
    (err) => err.statusCode === 400,
  );
});

test('智能选模常量、设置归一化与对话独立智能状态', (t) => {
  assert.equal(AGENT_AUTO, '__agent_auto__');
  assert.deepEqual(AUTO_MAX_REASONING_EFFORTS, ['high', 'xhigh', 'max']);
  assert.equal(DEFAULT_AUTO_MAX_REASONING_EFFORT, 'max');
  assert.equal(STEP5_SWEET_SPOT_EFFORT, 'high');
  const settings = normalizeSettings({ defaultReasoningEffort: AGENT_AUTO, autoMaxReasoningEffort: 'xhigh' });
  assert.equal(settings.defaultReasoningEffort, AGENT_AUTO);
  assert.equal(settings.autoMaxReasoningEffort, 'xhigh');
  assert.equal(normalizeSettings({ autoMaxReasoningEffort: 'low' }).autoMaxReasoningEffort, 'max');
  const { hub } = createAutoSelectionHub(t);
  const state = hub.store.updateConversationState('auto-state', {
    model: AGENT_AUTO, reasoningEffort: AGENT_AUTO, autoMaxReasoningEffort: 'high', uiLockOverride: true,
  });
  assert.equal(state.model, AGENT_AUTO);
  assert.equal(state.reasoningEffort, AGENT_AUTO);
  assert.equal(state.autoMaxReasoningEffort, 'high');
  const inherited = hub.store.updateConversationState('auto-state', { model: null, reasoningEffort: null, autoMaxReasoningEffort: null });
  assert.equal(inherited.model, null);
  assert.equal(inherited.reasoningEffort, null);
  assert.equal(inherited.autoMaxReasoningEffort, null);
});

test('智能选模与调档默认甜点档、真实模型兜底与来源元数据', (t) => {
  const { hub } = createAutoSelectionHub(t);
  hub.store.updateConversationState('auto-default', {
    model: AGENT_AUTO, reasoningEffort: AGENT_AUTO, autoMaxReasoningEffort: 'max', uiLockOverride: true,
  });
  const resolved = hub.resolveEffectiveParams({ conversationId: 'auto-default' });
  assert.equal(resolved.model, 'step-5');
  assert.equal(resolved.modelId, 'step-5');
  assert.equal(resolved.provider, 'stepfun');
  assert.equal(resolved.fullId, 'stepfun/step-5');
  assert.equal(resolved.reasoningEffort, 'high');
  assert.equal(resolved.agentAutoModel, true);
  assert.equal(resolved.agentAutoReasoningEffort, true);
  assert.equal(resolved.maxAutoReasoningEffort, 'max');
  assert.equal(resolved.source, 'agent_auto');
  assert.deepEqual(resolved.autoSelected, { model: true, effort: true });
  const response = hub.conversationResponse('auto-default');
  assert.equal(response.conversationStates['auto-default'].agentAutoModel, true);
  assert.equal(response.conversationStates['auto-default'].agentAutoReasoningEffort, true);
  assert.equal(response.conversationStates['auto-default'].maxAutoReasoningEffort, 'max');
  assert.equal(response.conversationStates['auto-default'].autoMaxReasoningEffort, 'max');
  assert.equal(response.conversationStates['auto-default'].hasCustomConfig, true);
});

test('UI 锁定下智能项接受调用方值而固定项继续锁定', (t) => {
  const { hub } = createAutoSelectionHub(t);
  hub.store.updateConversationState('auto-model-lock', { model: AGENT_AUTO, reasoningEffort: 'low', uiLockOverride: true });
  const modelAuto = hub.resolveEffectiveParams({
    conversationId: 'auto-model-lock', model: 'step/step-3.5-flash-2603', reasoningEffort: 'max',
  });
  assert.equal(modelAuto.model, 'step/step-3.5-flash-2603');
  assert.equal(modelAuto.reasoningEffort, 'low');
  assert.equal(modelAuto.source, 'agent_auto');
  assert.deepEqual(modelAuto.autoSelected, { model: true, effort: false });
  hub.store.updateConversationState('auto-effort-lock', { model: 'step-5', reasoningEffort: AGENT_AUTO, uiLockOverride: true });
  const effortAuto = hub.resolveEffectiveParams({ conversationId: 'auto-effort-lock', model: 'small', reasoningEffort: 'xhigh' });
  assert.equal(effortAuto.model, 'step-5');
  assert.equal(effortAuto.reasoningEffort, 'xhigh');
  assert.deepEqual(effortAuto.autoSelected, { model: false, effort: true });
});

test('Step 5 智能调档纠正 off、按上限钳制并记录原档位', (t) => {
  const { hub } = createAutoSelectionHub(t);
  hub.store.updateConversationState('step5-guard', {
    model: 'step-5', reasoningEffort: AGENT_AUTO, autoMaxReasoningEffort: 'high', uiLockOverride: true,
  });
  const fast = hub.resolveEffectiveParams({ conversationId: 'step5-guard', reasoningEffort: 'off' });
  assert.equal(fast.reasoningEffort, 'low');
  assert.equal(fast.autoSelected.cappedFrom, undefined);
  for (const requested of ['xhigh', 'max']) {
    const capped = hub.resolveEffectiveParams({ conversationId: 'step5-guard', reasoningEffort: requested });
    assert.equal(capped.reasoningEffort, 'high');
    assert.equal(capped.autoSelected.cappedFrom, requested);
  }
});

test('Flash 模型自动降级到最高不超标的兼容档位', (t) => {
  const { hub } = createAutoSelectionHub(t);
  hub.store.updateConversationState('flash-auto', { model: AGENT_AUTO, reasoningEffort: AGENT_AUTO, autoMaxReasoningEffort: 'max' });
  const resolved = hub.resolveEffectiveParams({
    conversationId: 'flash-auto', model: 'step/step-3.5-flash-2603', reasoningEffort: 'xhigh',
  });
  assert.equal(resolved.model, 'step/step-3.5-flash-2603');
  assert.equal(resolved.reasoningEffort, 'high');
  assert.deepEqual(resolved.autoSelected, { model: true, effort: true });
});

test('forceModel 显式覆盖固定项并绕过 Step 5 智能 off 纠正', (t) => {
  const { hub } = createAutoSelectionHub(t);
  hub.store.updateConversationState('force-override', { model: 'step-5', reasoningEffort: 'high', uiLockOverride: true });
  const flash = hub.resolveEffectiveParams({
    conversationId: 'force-override', forceModel: true, model: 'step/step-3.5-flash-2603', reasoningEffort: 'low',
  });
  assert.equal(flash.model, 'step/step-3.5-flash-2603');
  assert.equal(flash.reasoningEffort, 'low');
  assert.equal(flash.source, 'user_forced');
  hub.store.updateConversationState('force-off', { model: 'step-5', reasoningEffort: AGENT_AUTO, uiLockOverride: true });
  const off = hub.resolveEffectiveParams({ conversationId: 'force-off', forceModel: true, reasoningEffort: 'off' });
  assert.equal(off.reasoningEffort, 'off');
  assert.equal(off.source, 'user_forced');
});

test('config.toml 同步拒绝智能常量并只写固定项', (t) => {
  const { hub, home } = createAutoSelectionHub(t);
  const cfg = join(home, 'config.toml');
  hub.store.updateConversationState('sync-auto', { model: AGENT_AUTO, reasoningEffort: AGENT_AUTO });
  const before = readFileSync(cfg, 'utf8');
  const skipped = hub.syncSettingsToConfigToml(hub.resolveEffectiveParams({ conversationId: 'sync-auto' }));
  assert.equal(skipped.synced, false);
  assert.equal(skipped.reason, 'agent_auto');
  assert.equal(readFileSync(cfg, 'utf8'), before);
  hub.store.updateConversationState('sync-auto', { model: AGENT_AUTO, reasoningEffort: 'low' });
  assert.equal(hub.syncSettingsToConfigToml(hub.resolveEffectiveParams({ conversationId: 'sync-auto' })).synced, true);
  const modelAuto = readFileSync(cfg, 'utf8');
  assert.match(modelAuto, /defaultModel = "step-5"/);
  assert.match(modelAuto, /defaultThinkingLevel = "low"/);
  assert.doesNotMatch(modelAuto, /__agent_auto__/);
  hub.store.updateConversationState('sync-auto', { model: 'step/step-3.5-flash-2603', reasoningEffort: AGENT_AUTO });
  assert.equal(hub.syncSettingsToConfigToml(hub.resolveEffectiveParams({ conversationId: 'sync-auto' })).synced, true);
  const effortAuto = readFileSync(cfg, 'utf8');
  assert.match(effortAuto, /defaultProvider = "step"/);
  assert.match(effortAuto, /defaultModel = "step-3.5-flash-2603"/);
  assert.match(effortAuto, /defaultThinkingLevel = "low"/);
  assert.doesNotMatch(effortAuto, /__agent_auto__/);
});

test('智能模式连接测试使用真实兜底模型并展示智选文案', async (t) => {
  const { hub } = createAutoSelectionHub(t);
  hub.store.updateConversationState('smart-connection', { model: AGENT_AUTO, reasoningEffort: AGENT_AUTO, autoMaxReasoningEffort: 'max' });
  hub.refreshQuota = async () => ({ available: false });
  hub.pool.checkIdleWorker = async () => true;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [{ id: 'step-5' }] }));
  const result = await hub.testConnection({ conversationId: 'smart-connection' });
  assert.equal(result.ok, true);
  assert.equal(result.model, 'step-5');
  assert.equal(result.reasoningEffort, 'high');
  assert.equal(result.agentAutoModel, true);
  assert.equal(result.agentAutoReasoningEffort, true);
  assert.match(result.message, /智能选模（兜底 step-5） \/ 智能调档（≤max）/);
});

test('任务实时摘要、归档与历史保留智选来源和封顶信息', (t) => {
  const { hub, work } = createAutoSelectionHub(t);
  hub.store.createJob({
    jobId: 'smart-job', prompt: 'smart', cwd: work, conversationId: 'smart-history', model: 'step-5', reasoningEffort: 'high',
    selectionSource: 'agent_auto', autoSelected: { model: true, effort: true, cappedFrom: 'max' },
  });
  const active = hub.store.listActiveJobs()[0];
  assert.equal(active.selectionSource, 'agent_auto');
  assert.deepEqual(active.autoSelected, { model: true, effort: true, cappedFrom: 'max' });
  hub.store.finishJob('smart-job', { status: 'completed', responseText: 'done' });
  const history = hub.store.listConversationHistory('smart-history')[0];
  assert.equal(history.selectionSource, 'agent_auto');
  assert.deepEqual(history.autoSelected, { model: true, effort: true, cappedFrom: 'max' });
  const archived = json(join(hub.store.paths.jobsDir, 'smart-job.json'));
  assert.equal(archived.selectionSource, 'agent_auto');
  assert.deepEqual(archived.autoSelected, { model: true, effort: true, cappedFrom: 'max' });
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
  const originalSession = reused.state.sessionId;
  await assert.rejects(reused.prepareSession({ threadId: 'registered-thread', sessionFile: null }), /原会话文件已丢失/);
  assert.equal(reused.state.sessionId, originalSession);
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

test('Base URL 规范化并返回解析后的模型与费用地址', (t) => {
  const home = temp();
  t.after(() => removeTemp(home));
  writeFileSync(join(home, 'config.toml'), 'defaultProvider = "stepfun"\ndefaultModel = "step-5"\n');
  write(join(home, 'models.json'), { providers: { stepfun: { baseUrl: 'https://api.stepfun.com/v1/responses/', models: [{ id: 'step-5' }] } } });
  assert.equal(normalizeBaseUrl('https://example.com/v1/chat/completions/'), 'https://example.com/v1');
  const catalog = readLocalCatalog({ home, env: {} });
  assert.equal(catalog.baseUrl, 'https://api.stepfun.com/v1');
  assert.equal(catalog.providerConfig.resolvedModelsUrl, 'https://api.stepfun.com/v1/models');
  assert.equal(catalog.providerConfig.resolvedCostUrl, 'https://api.stepfun.com/desk/v2/open/cost');
  assert.equal(catalog.providerConfig.crossOriginCost, false);
  const secretInUrl = randomUUID();
  write(join(home, 'models.json'), { providers: { stepfun: { baseUrl: `https://models.example.invalid/v1?api_key=${secretInUrl}` } } });
  const invalid = readLocalCatalog({ home, env: {} });
  assert.equal(invalid.baseUrl, '');
  assert.equal(invalid.providerConfig.baseUrl, '');
  assert.equal(invalid.providerConfig.resolvedModelsUrl, '');
  assert.equal(invalid.providerConfig.resolvedCostUrl, '');
  assert.ok(invalid.providerConfig.baseUrlError);
  assert.doesNotMatch(JSON.stringify(invalid.providerConfig), new RegExp(secretInUrl));
});

test('胶囊轻量快照包含阶段、最近失败与补全线程元数据', async (t) => {
  const root = temp(), home = join(root, 'home'), data = join(root, 'data'), work = join(root, 'work');
  for (const dir of [home, data, work]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, 'config.toml'), 'defaultProvider = "stepfun"\ndefaultModel = "step-5"\ndefaultThinkingLevel = "max"\n');
  write(join(home, 'models.json'), { providers: { stepfun: { baseUrl: 'https://api.stepfun.com/v1', models: [{ id: 'step-5' }] } } });
  write(getBridgePaths(data).threadsFile, { malformed: null });
  const hub = new StepCodeBridgeHub({ dataDir: data, env: { STEPCODE_HOME: home, PATH: '' } });
  hub.warmMetadata = async () => {};
  t.after(async () => { await hub.shutdown(); removeTemp(root); });
  hub.store.updateConversationState('capsule-conv', { title: 'Capsule title', workspacePath: work });
  hub.store.saveThreadMeta('capsule-thread', { conversationId: 'capsule-conv', cwd: work, sessionFile: join(root, 'session.json') });
  hub.store.createJob({ jobId: 'capsule-active', threadId: 'capsule-thread', prompt: 'active', cwd: work, conversationId: 'capsule-conv', model: 'step-5' });
  hub.store.createJob({ jobId: 'capsule-failed', prompt: 'failed', cwd: work, conversationId: 'capsule-conv', model: 'step-5' });
  hub.store.finishJob('capsule-failed', { status: 'failed', error: 'boom' });
  const snapshot = hub.getCapsuleSnapshot();
  assert.deepEqual(Object.keys(snapshot.activeJobs[0]).sort(), ['autoSelected', 'avgTokPerSec', 'conversationId', 'durationMs', 'jobId', 'lastStep', 'liveTokPerSec', 'model', 'phase', 'reasoningEffort', 'selectionSource', 'startedAt'].sort());
  assert.equal(snapshot.activeJobs[0].phase, 'starting');
  assert.equal(snapshot.quota.provider, 'stepfun');
  assert.ok(snapshot.recentFailures.some((job) => job.jobId === 'capsule-failed'));
  assert.equal(snapshot.conversationStates['capsule-conv'].effectiveModel, 'step-5');
  const state = await hub.getState({ conversationId: 'capsule-conv', view: 'monitor' });
  assert.deepEqual(state.conversationGroups, []);
  assert.equal(state.threads.length, 1);
  assert.equal(state.threads[0].title, 'Capsule title');
  assert.equal(state.threads[0].model, 'step-5');
});

// Register IDs from the actual rendered markup and dispatch native click events to their listeners.
function createMarkupFixture(onWrite = () => {}) {
  const nodes = new Map();
  const matches = (node, selector) => {
    if (selector.startsWith('#')) return node.id === selector.slice(1);
    if (selector === '[data-scroll-key]') return Boolean(node.getAttribute('data-scroll-key'));
    if (selector.startsWith('[data-scroll-key^="')) return (node.getAttribute('data-scroll-key') || '').startsWith(selector.slice(19, -2));
    if (selector === 'details[data-detail-key]') return Boolean(node.getAttribute('data-detail-key'));
    if (selector.startsWith('.')) return node.classList.contains(selector.slice(1));
    return false;
  };
  class MarkupNode extends EventTarget {
    constructor(id = '') {
      super();
      this.id = id;
      this.attributes = new Map();
      this.dataset = {};
      this.hidden = false;
      this.disabled = false;
      this.scrollTop = 0;
      this.scrollLeft = 0;
      this.scrollHeight = 0;
      this.clientHeight = 0;
      const classes = new Set();
      this.classList = {
        add: (...names) => names.forEach((name) => classes.add(name)),
        remove: (...names) => names.forEach((name) => classes.delete(name)),
        contains: (name) => classes.has(name),
        toggle: (name, force) => {
          const enabled = force === undefined ? !classes.has(name) : Boolean(force);
          if (enabled) classes.add(name); else classes.delete(name);
          return enabled;
        },
      };
      this.children = [];
      this.html = '';
      this.text = '';
      if (id) nodes.set(id, this);
    }
    remove() {
      for (const child of [...this.children]) child.remove();
      if (this.id && nodes.get(this.id) === this) nodes.delete(this.id);
      if (this.parentElement) {
        const siblings = this.parentElement.children;
        siblings.splice(siblings.indexOf(this), 1);
        this.parentElement = null;
      }
    }
    set innerHTML(markup) {
      for (const child of [...this.children]) child.remove();
      this.html = markup;
      this.children = [];
      for (const [, tag, content] of markup.matchAll(/<([a-z][^<>]*)>([^<]*)/gi)) {
        const id = tag.match(/\sid="([^"]+)"/i)?.[1] || '';
        const scrollKey = tag.match(/\sdata-scroll-key="([^"]+)"/i)?.[1] || '';
        const detailKey = tag.match(/\sdata-detail-key="([^"]+)"/i)?.[1] || '';
        if (!id && !scrollKey && !detailKey) continue;
        const child = new MarkupNode(id);
        child.disabled = /\sdisabled(?:\s|$)/i.test(tag);
        child.text = content;
        for (const [, name, value] of tag.matchAll(/([:\w-]+)="([^"]*)"/g)) child.setAttribute(name, value);
        child.parentElement = this;
        this.children.push(child);
      }
      onWrite();
    }
    get innerHTML() { return this.html; }
    get firstChild() { return Boolean(this.html); }
    get textContent() { return this.text; }
    set textContent(value) { this.text = value; onWrite(); }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    setAttribute(name, value) { this.attributes.set(name, value); }
    removeAttribute(name) { this.attributes.delete(name); }
    contains(node) {
      for (let cur = node; cur; cur = cur.parentElement) if (cur === this) return true;
      return false;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    querySelectorAll(selector) {
      const found = [];
      for (const child of this.children) {
        if (matches(child, selector)) found.push(child);
        found.push(...child.querySelectorAll(selector));
      }
      return found;
    }
    replaceWith(node) {
      const siblings = this.parentElement.children;
      siblings[siblings.indexOf(this)] = node;
      node.parentElement = this.parentElement;
      if (node.id) nodes.set(node.id, node);
      if (this.id && nodes.get(this.id) === this) nodes.delete(this.id);
    }
    click() { if (!this.disabled) this.dispatchEvent(new Event('click')); }
  }
  return { create: (id) => new MarkupNode(id), getElementById: (id) => nodes.get(id) || null };
}

function connectCapsuleWindow(injector, context) {
  injector._sessions.set('fixture', { connected: true, close() {},
    evaluate: async (expr) => ({ result: { value: runInNewContext(expr, context) } }),
  });
}

function createCapsuleWindow() {
  let mutations = 0;
  const timers = new Map();
  class Element {
    constructor(id) {
      this.id = id;
      this.children = [];
      this.parentElement = null;
      let css = '';
      this.style = {
        get cssText() { return css; },
        set cssText(value) { css = value; mutations++; },
        get display() { return css.match(/(?:^|;)\s*display\s*:\s*([^;]+)/i)?.[1]?.trim() || ''; },
        set display(value) {
          const pattern = /(^|;)\s*display\s*:\s*[^;]*/i;
          css = pattern.test(css)
            ? css.replace(pattern, (_match, separator) => `${separator}display:${value}`)
            : `${css}${css ? ';' : ''}display:${value}`;
          mutations++;
        },
      };
    }
    get firstElementChild() { return this.children[0] || null; }
    get lastElementChild() { return this.children.at(-1) || null; }
    get nextElementSibling() {
      const siblings = this.parentElement?.children || [];
      return siblings[siblings.indexOf(this) + 1] || null;
    }
    get previousElementSibling() {
      const siblings = this.parentElement?.children || [];
      return siblings[siblings.indexOf(this) - 1] || null;
    }
    getAttribute(name) { return name === 'style' ? this.style.cssText : null; }
    setAttribute(name, value) {
      assert.equal(name, 'style');
      this.style.cssText = value;
    }
    querySelector(selector) {
      if (selector === ':scope > div.shrink-0') return this.lastElementChild;
      for (const child of this.children) {
        if ('#' + child.id === selector) return child;
        const found = child.querySelector(selector);
        if (found) return found;
      }
      return null;
    }
    querySelectorAll() { return this.children.filter((node) => node.textContent); }
    remove() {
      if (!this.parentElement) return;
      const siblings = this.parentElement.children;
      siblings.splice(siblings.indexOf(this), 1);
      this.parentElement = null;
      mutations++;
    }
    insertBefore(node, ref) {
      assert.notEqual(node, ref, 'redundant self-insertion');
      node.remove();
      const index = ref ? this.children.indexOf(ref) : this.children.length;
      assert.ok(index >= 0, 'reference is a child of this container');
      this.children.splice(index, 0, node);
      node.parentElement = this;
      mutations++;
    }
    appendChild(node) { this.insertBefore(node, null); }
    attachShadow() {
      const dom = createMarkupFixture(() => { mutations++; });
      this.shadowRoot = dom.create('shadow');
      this.shadowRoot.getElementById = dom.getElementById;
      return this.shadowRoot;
    }
  }
  function add(id, parent) {
    const node = new Element(id);
    parent?.appendChild(node);
    return node;
  }
  const body = add('body');
  const menuBar = add('window-menu', body);
  add('menu-buttons', menuBar);
  const controls = add('window-controls', body);
  const pane = add('pane', body);
  add('chat-title', pane);
  const group = add('pane-actions', pane);
  const usage = add('ag-usage-monitor-capsule', group);
  const composer = add('composer', body);
  const editor = add('editor', composer);
  editor.getBoundingClientRect = () => ({ width: 300, height: 60 });
  const auto = add('auto', composer);
  auto.textContent = 'Auto';
  const send = add('send', composer);
  send.textContent = 'Send';
  const byId = (id) => body.querySelector('#' + id);
  const document = {
    body, createElement: () => add(''), getElementById: byId,
    querySelector(selector) {
      if (selector === '[data-testid="title-menu-bar"]') return byId('window-menu');
      if (selector === '[class*="@container/titlebar"]') return byId('pane');
      return null;
    },
    querySelectorAll: (selector) => selector.startsWith('iframe') ? [] : [editor],
  };
  const location = new URL('http://localhost/c/current');
  const window = Object.assign(new EventTarget(), { location, navigation: new EventTarget() });
  const source = readFileSync(join(PLUGIN_ROOT, 'sidecars/panel/overlay-client.js'), 'utf8');
  const context = { window, document, location, setTimeout, clearTimeout,
    setInterval(fn, ms) { timers.set(fn, ms); return fn; },
    clearInterval(fn) { timers.delete(fn); },
  };
  function load() {
    runInNewContext(source, context);
    return window.__AGYStepCodeBridgeOverlay;
  }
  function tick(ms) {
    for (const [fn, delay] of timers) if (ms === undefined || ms === delay) fn();
  }
  function stable(parent, children) {
    assert.deepEqual(parent.children.map((node) => node.id), children.map((node) => node.id));
    const before = mutations;
    tick(); tick();
    assert.equal(mutations, before, 'stable ticks must not move, restyle, or redraw the capsule');
  }
  return { body, menuBar, controls, pane, group, usage, composer, editor, auto, send, add, byId, load, tick, stable, timers, context };
}

test('窗口菜单栏在两种加载顺序、热重载和卸载时保持稳定', () => {
  const slotId = 'agy-bridge-topbar-slot';
  for (const peerFirst of [false, true]) {
    const { body, menuBar, controls, group, usage, add, byId, load, tick, stable, timers } = createCapsuleWindow();
    // A previous injector can leave its capsule in a slot outside the current menu.
    const oldSlot = add(slotId, peerFirst ? body : menuBar);
    const stale = add('agy-stepcode-bridge-capsule', oldSlot);
    const peer = add('agy-codex-bridge-capsule', peerFirst ? oldSlot : null);
    let overlay = load();
    let own = byId('agy-stepcode-bridge-capsule');
    const slot = byId(slotId);
    assert.equal(stale.parentElement, null);
    assert.equal(slot === oldSlot, peerFirst);
    assert.equal(slot.parentElement, menuBar);
    assert.equal(menuBar.lastElementChild, slot);
    assert.equal(menuBar.nextElementSibling, controls);
    assert.match(slot.style.cssText, /margin-left:auto/);
    assert.match(slot.style.cssText, /-webkit-app-region:no-drag/);
    assert.match(own.style.cssText, /-webkit-app-region:no-drag/);
    if (!peerFirst) {
      stable(slot, [own]);
      slot.insertBefore(peer, own);
      tick();
    }
    stable(slot, [own, peer]);
    stable(group, [usage]);
    add('late-menu-item', menuBar);
    tick();
    assert.equal(menuBar.lastElementChild, slot);
    overlay = load();
    assert.equal(own.parentElement, null);
    own = byId('agy-stepcode-bridge-capsule');
    assert.equal(byId(slotId), slot);
    assert.equal(timers.size, 1);
    stable(slot, [own, peer]);
    overlay.dispose();
    assert.equal(byId(slotId), slot);
    assert.deepEqual(slot.children, [peer]);
    overlay = load();
    peer.remove();
    overlay.dispose();
    assert.equal(byId(slotId), null);
    assert.equal(timers.size, 0);
    assert.deepEqual(group.children, [usage]);
  }
});

test('输入栏、聊天标题栏和固定位置回退保持顺序稳定', () => {
  const { body, menuBar, pane, group, usage, composer, editor, auto, send, add, byId, load, tick, stable } = createCapsuleWindow();
  const overlay = load();
  const own = byId('agy-stepcode-bridge-capsule');
  const peer = add('agy-codex-bridge-capsule');
  composer.insertBefore(peer, auto);
  const state = overlay.getState();
  overlay.updateState({ ...state, settings: { ...state.settings, capsuleDockMode: 'composer' } });
  stable(composer, [editor, own, peer, auto, send]);
  assert.equal(byId('agy-bridge-topbar-slot'), null);
  menuBar.remove();
  group.insertBefore(peer, usage);
  overlay.updateState(state);
  stable(group, [own, peer, usage]);
  usage.remove();
  tick();
  stable(group, [peer, own]);
  peer.remove();
  tick();
  stable(group, [own]);
  pane.id = 'obsolete-pane';
  tick();
  assert.equal(own.parentElement, body);
  assert.match(own.style.cssText, /position:fixed;top:4px;right:380px;/);
  stable(body, [...body.children]);
  overlay.dispose();
  assert.equal(own.parentElement, null);
});

test('面板智能选型选项、一键切换、上限与智选徽标不暴露内部常量', async () => {
  const cid = 'panel-smart';
  const effective = {
    model: 'step-5', reasoningEffort: 'high', agentAutoModel: true, agentAutoReasoningEffort: true,
    maxAutoReasoningEffort: 'xhigh', source: 'agent_auto', autoSelected: { model: true, effort: true, cappedFrom: 'max' },
  };
  const active = {
    jobId: 'smart-active', conversationId: cid, status: 'running', phase: 'thinking', model: 'step-5', reasoningEffort: 'high',
    selectionSource: 'agent_auto', autoSelected: { model: true, effort: true, cappedFrom: 'max' }, durationMs: 1000, prompt: 'smart',
  };
  const state = {
    settings: { uiTheme: 'light', defaultModel: AGENT_AUTO, defaultReasoningEffort: AGENT_AUTO, autoMaxReasoningEffort: 'xhigh' },
    conversationId: cid,
    conversationState: { conversationId: cid, model: AGENT_AUTO, reasoningEffort: AGENT_AUTO, autoMaxReasoningEffort: 'xhigh', effectiveDefaults: effective },
    conversationStates: { [cid]: { conversationId: cid, enabled: true, model: AGENT_AUTO, reasoningEffort: AGENT_AUTO, autoMaxReasoningEffort: 'xhigh', effectiveDefaults: effective } },
    effectiveDefaults: effective,
    configDefaults: { defaultProvider: 'stepfun', model: 'step-5', defaultThinkingLevel: 'max' },
    models: [{ id: 'step-5', provider: 'stepfun', fullId: 'stepfun/step-5', displayName: 'Step 5', supportedReasoningEfforts: ['off', 'low', 'high', 'xhigh', 'max'] }],
    conversationActiveJobs: [active], activeJobs: [active], conversationHistory: [], quota: null,
  };
  const posts = [];
  const { getElementById } = createSidecarWindow(cid, async (path, { method, body } = {}) => {
    const payload = method === 'POST' && body ? JSON.parse(body) : null;
    if (method === 'POST') posts.push({ path, body: payload });
    if (path === '/api/settings') {
      Object.assign(state.conversationState, payload.conversationState);
      Object.assign(state.conversationStates[cid], payload.conversationState);
      return Response.json({ conversationState: state.conversationState, conversationStates: state.conversationStates });
    }
    if (path === '/api/sync-config') return Response.json({ synced: false, reason: 'agent_auto', configDefaults: state.configDefaults });
    if (path.startsWith('/api/job')) return Response.json({ job: active });
    return Response.json(state);
  });
  await until(() => getElementById('wb-quick-auto'));
  const html = [
    getElementById('mon-control-slot')?.innerHTML,
    getElementById('mon-active-slot')?.innerHTML,
    getElementById('mon-inspector-slot')?.innerHTML,
  ].filter(Boolean).join('\n');
  const visible = html.replace(/<[^>]*>/g, ' ');
  assert.match(visible, /由 Gemini 智能选择（按任务匹配模型）/);
  assert.match(visible, /由 Gemini 智能选择（按难度调档 · 甜点 high）/);
  assert.match(visible, /智能调档上限/);
  assert.match(visible, /当前生效：/);
  assert.match(visible, /智选/);
  assert.doesNotMatch(visible, /__agent_auto__/);
  assert.ok(getElementById('wb-auto-max-chips'));
  assert.equal(getElementById('wb-quick-auto').textContent, '已开启智能选型');
  assert.equal(getElementById('wb-refresh-quota').textContent, '↻ 刷新额度');
  assert.match(getElementById('mon-control-slot').innerHTML, /更多 ▾/);
  getElementById('wb-quick-auto').click();
  await until(() => posts.some((post) => post.path === '/api/settings'));
  assert.deepEqual(posts.find((post) => post.path === '/api/settings').body.conversationState, {
    model: 'step-5', reasoningEffort: 'max',
  });
  await until(() => (getElementById('wb-quick-auto')?.textContent || '').includes('一键智能选型'));
  getElementById('wb-quick-auto').click();
  await until(() => posts.filter((post) => post.path === '/api/settings').length >= 2);
  assert.deepEqual(posts.filter((post) => post.path === '/api/settings').at(-1).body.conversationState, {
    model: AGENT_AUTO, reasoningEffort: AGENT_AUTO,
  });
  getElementById('wb-sync-toml').click();
  await until(() => (getElementById('toast-box')?.textContent || '').includes('未写入 config.toml'));
  assert.doesNotMatch(getElementById('toast-box').textContent, /__agent_auto__/);
});

test('历史对话分组与调用行展示智选和指定且不暴露内部常量', async () => {
  const cid = 'panel-smart-history';
  const conv = { conversationId: cid, enabled: true, model: AGENT_AUTO, reasoningEffort: AGENT_AUTO, autoMaxReasoningEffort: 'high' };
  const smartRow = {
    jobId: 'history-smart', conversationId: cid, status: 'completed', model: 'step-5', reasoningEffort: 'high', durationMs: 1000,
    promptPreview: 'smart', selectionSource: 'agent_auto', autoSelected: { model: true, effort: true, cappedFrom: 'max' },
  };
  const forcedRow = {
    jobId: 'history-forced', conversationId: cid, status: 'completed', model: 'step-5', reasoningEffort: 'max', durationMs: 1000,
    promptPreview: 'forced', selectionSource: 'user_forced', autoSelected: null,
  };
  const state = {
    settings: { uiTheme: 'light', defaultModel: AGENT_AUTO, defaultReasoningEffort: AGENT_AUTO, autoMaxReasoningEffort: 'high' },
    conversationId: cid, conversationState: conv, conversationStates: { [cid]: conv }, effectiveDefaults: {},
    configDefaults: { defaultProvider: 'stepfun', model: 'step-5', defaultThinkingLevel: 'max' }, models: [],
    conversationActiveJobs: [], activeJobs: [], conversationHistory: [smartRow, forcedRow], history: [smartRow, forcedRow],
    conversationGroups: [{ conversationId: cid, state: conv, activeJobs: [], history: [smartRow, forcedRow], historyCount: 2 }],
  };
  const { getElementById } = createSidecarWindow(cid, async () => Response.json(state), { tab: 'history' });
  await until(() => (getElementById('hist-list-slot')?.innerHTML || '').includes('history-smart'));
  const visible = getElementById('hist-list-slot').innerHTML.replace(/<[^>]*>/g, ' ');
  assert.match(visible, /Gemini 智能选择 · Gemini 智能调档/);
  assert.match(visible, /智选/);
  assert.match(visible, /指定/);
  assert.doesNotMatch(visible, /__agent_auto__/);
});

test('胶囊按对话独立隐藏，路由切换零延迟显隐且面板恢复保留 composer', async (t) => {
  const { hub } = createAutoSelectionHub(t);
  const cid = 'capsule-current', otherCid = 'capsule-other';
  hub.store.updateSettings({ capsuleDockMode: 'composer', enableWindowOverlay: true });
  const hiddenState = hub.store.updateConversationState(cid, { capsuleHidden: true });
  assert.equal(hiddenState.capsuleHidden, true);
  assert.equal(hub.getCapsuleSnapshot({ conversationId: cid }).conversationStates[cid].capsuleHidden, true);
  assert.equal(hub.conversationResponse(cid).conversationStates[cid].hasCustomConfig, true);
  assert.equal(hub.store.updateConversationState(cid, { capsuleHidden: null }).capsuleHidden, null);
  assert.equal(hub.conversationResponse(cid).conversationStates[cid].hasCustomConfig, false);

  let settingsChanged = 0;
  let overlay;
  const httpBridge = new HttpBridgeServer({ hub, onSettingsChanged: () => {
    settingsChanged++;
    if (overlay) overlay.updateState({ ...overlay.getState(), settings: hub.store.getSettings(),
      conversationStates: hub.getCapsuleSnapshot({ conversationId: cid }).conversationStates });
  } });
  await assert.rejects(
    httpBridge.dispatchApi('POST', '/api/capsule-visibility', {}, { visible: 'false' }),
    (err) => err.statusCode === 400,
  );

  const { context, byId, load } = createCapsuleWindow();
  context.location.pathname = `/c/${cid}`;
  overlay = load();
  overlay.updateState({ ...overlay.getState(), settings: { ...overlay.getState().settings, capsuleDockMode: 'composer', enableWindowOverlay: true },
    conversationStates: { [cid]: { conversationId: cid, capsuleHidden: false }, [otherCid]: { conversationId: otherCid, capsuleHidden: false } } });
  const injector = new CdpCapsuleInjector({ hub, httpBridge });
  const disposeTargets = t.mock.method(injector, '_disposeTargets');
  connectCapsuleWindow(injector, context);
  t.after(() => injector.dispose());
  const host = byId('agy-stepcode-bridge-capsule');
  const dockParent = host.parentElement;
  const hide = host.shadowRoot.getElementById('cap-hide');
  assert.match(hide.getAttribute('title'), /隐藏当前对话的悬浮胶囊.*其他对话不受影响/);
  hide.click();
  hide.click();
  assert.equal(byId('agy-stepcode-bridge-capsule'), null);
  assert.equal(context.window.__AGYStepCodeBridgeOverlay, overlay);
  const queue = context.window.__AGYStepCodeBridgeConfig.rpcQueue;
  assert.equal(queue.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify({ method: queue[0].method, path: queue[0].path, body: queue[0].body })),
    { method: 'POST', path: '/api/capsule-visibility', body: { conversationId: cid, visible: false } });
  overlay.updateState({ ...overlay.getState(), conversationStates: { [cid]: { conversationId: cid, capsuleHidden: false } } });
  assert.equal(byId('agy-stepcode-bridge-capsule'), null, '飞行中的旧快照不得让胶囊重新闪烁');
  await injector._drainRpcQueues();
  assert.equal(hub.store.getConversationState(cid).capsuleHidden, true);
  assert.equal(hub.store.getSettings().enableWindowOverlay, true);
  assert.equal(hub.store.getSettings().capsuleDockMode, 'composer');
  assert.equal(settingsChanged, 1);
  assert.equal(disposeTargets.mock.calls.length, 0);

  context.location.pathname = `/c/${otherCid}`;
  context.window.dispatchEvent(new Event('popstate'));
  assert.ok(byId('agy-stepcode-bridge-capsule'), '切换到未隐藏的 B 对话必须立即重新挂载');
  assert.equal(byId('agy-stepcode-bridge-capsule').parentElement, dockParent);
  context.location.pathname = `/c/${cid}`;
  context.window.dispatchEvent(new Event('popstate'));
  assert.equal(byId('agy-stepcode-bridge-capsule'), null, '切回隐藏的 A 对话必须立即隐藏');
  assert.equal(context.window.__AGYStepCodeBridgeOverlay, overlay);

  const posts = [];
  const panelState = {
    settings: hub.store.getSettings(), models: [], diagnostics: {}, effectiveDefaults: {}, conversationId: cid,
    conversationState: hub.store.getConversationState(cid), conversationStates: hub.conversationResponse(cid).conversationStates,
    conversationActiveJobs: [], conversationHistory: [], threads: [],
  };
  const { getElementById } = createSidecarWindow(cid, async (path, { method, body }) => {
    if (path === '/api/capsule-visibility') {
      const payload = JSON.parse(body);
      posts.push({ method, body: payload });
      const result = await httpBridge.dispatchApi(method, path, {}, payload);
      Object.assign(panelState, { settings: result.settings, conversationState: result.conversationState,
        conversationStates: result.conversationStates });
      return Response.json(result);
    }
    return Response.json(panelState);
  }, { tab: 'settings' });
  await until(() => getElementById('set-dock'));
  assert.equal(getElementById('btn-toggle-capsule').textContent, '显示胶囊');
  assert.match(getElementById('tab-content').innerHTML, /<option value="composer" selected>/);

  hub.store.updateSettings({ enableWindowOverlay: false });
  panelState.settings = hub.store.getSettings();
  overlay.updateState({ ...overlay.getState(), settings: panelState.settings });
  assert.equal(byId('agy-stepcode-bridge-capsule'), null);
  getElementById('btn-toggle-capsule').click();
  await until(() => getElementById('btn-toggle-capsule')?.textContent === '隐藏胶囊');
  assert.deepEqual(posts, [{ method: 'POST', body: { conversationId: cid, visible: true } }]);
  assert.equal(hub.store.getSettings().enableWindowOverlay, true);
  assert.equal(hub.store.getSettings().capsuleDockMode, 'composer');
  assert.match(getElementById('tab-content').innerHTML, /<option value="composer" selected>/);
  assert.match(getElementById('toast-box').textContent, /已恢复显示当前对话的悬浮胶囊/);
  assert.equal(settingsChanged, 2);
  await until(() => byId('agy-stepcode-bridge-capsule') !== null);
  assert.equal(byId('agy-stepcode-bridge-capsule').parentElement, dockParent);

  hub.store.updateSettings({ capsuleDockMode: 'sidebar', enableWindowOverlay: false });
  const restored = await httpBridge.dispatchApi('POST', '/api/capsule-visibility', {}, { visible: true });
  assert.equal(restored.scope, 'global');
  assert.equal(restored.visible, true);
  assert.equal(restored.settings.capsuleDockMode, 'dual');
  await httpBridge.dispatchApi('POST', '/api/settings', {}, { settings: { uiTheme: 'dark' } });
  assert.equal(settingsChanged, 4);
});

test('Sidecar 路由一致性守卫覆盖面板调用的全部 /api 路径', () => {
  const sidecarSource = readFileSync(join(PLUGIN_ROOT, 'sidecars/panel/main.mjs'), 'utf8');
  const panelSource = readFileSync(join(PLUGIN_ROOT, 'sidecars/panel/web/app.js'), 'utf8');
  const registeredRoutes = new Set(
    [...sidecarSource.matchAll(/const (?:GET|POST)_ROUTES = \[([\s\S]*?)\];/g)]
      .flatMap((match) => [...match[1].matchAll(/['"]([^'"]+)['"]/g)].map((route) => route[1])),
  );
  const panelRoutes = [...panelSource.matchAll(/\bapi\(\s*[`'"]([^`'"?]+)(?:\?[^`'"]*)?[`'"]/g)]
    .map((match) => match[1]);
  assert.ok(registeredRoutes.size > 0, 'Sidecar route tables must not be empty');
  assert.ok(panelRoutes.length > 0, 'Panel API calls must not be empty');
  for (const route of new Set(panelRoutes)) {
    assert.ok(registeredRoutes.has(route), `Panel calls ${route}, but the Sidecar does not register it`);
  }
});

test('旧版 Sidecar 胶囊路由返回 404 时面板自动回退并完成当前对话显隐', async (t) => {
  const { hub } = createAutoSelectionHub(t);
  const cid = 'panel-capsule-fallback';
  let settingsChanged = 0;
  const httpBridge = new HttpBridgeServer({ hub, onSettingsChanged: () => { settingsChanged++; } });
  const panelState = {
    settings: hub.store.getSettings(), models: [], diagnostics: {}, effectiveDefaults: {}, conversationId: cid,
    conversationState: hub.store.getConversationState(cid), conversationStates: hub.conversationResponse(cid).conversationStates,
    conversationActiveJobs: [], conversationHistory: [], threads: [],
  };
  const posts = [];
  const { getElementById } = createSidecarWindow(cid, async (path, { method, body }) => {
    if (method === 'POST') {
      const payload = JSON.parse(body);
      posts.push({ path, method, body: payload });
      if (path === '/api/capsule-visibility') {
        return Response.json({ error: 'Not found: POST /api/capsule-visibility' }, { status: 404 });
      }
      if (path === '/api/settings') {
        const result = await httpBridge.dispatchApi(method, path, {}, payload);
        Object.assign(panelState, result);
        return Response.json(result);
      }
    }
    return Response.json(panelState);
  }, { tab: 'settings' });

  await until(() => getElementById('set-dock') && getElementById('btn-toggle-capsule'));
  assert.equal(getElementById('btn-toggle-capsule').textContent, '隐藏胶囊');
  getElementById('btn-toggle-capsule').click();
  await until(() => posts.some((post) => post.path === '/api/settings'));
  assert.equal(getElementById('btn-toggle-capsule')?.textContent, '显示胶囊', getElementById('toast-box').textContent);
  assert.deepEqual(posts, [
    { path: '/api/capsule-visibility', method: 'POST', body: { conversationId: cid, visible: false } },
    { path: '/api/settings', method: 'POST', body: { capsuleVisibility: { conversationId: cid, visible: false } } },
  ]);
  assert.equal(hub.store.getConversationState(cid).capsuleHidden, true);
  assert.equal(settingsChanged, 1);
  assert.match(getElementById('toast-box').textContent, /已隐藏当前对话的悬浮胶囊/);
  assert.doesNotMatch(getElementById('toast-box').textContent, /失败|404/);

  getElementById('btn-toggle-capsule').click();
  await until(() => getElementById('btn-toggle-capsule')?.textContent === '隐藏胶囊');
  assert.deepEqual(posts.slice(2), [
    { path: '/api/capsule-visibility', method: 'POST', body: { conversationId: cid, visible: true } },
    { path: '/api/settings', method: 'POST', body: { capsuleVisibility: { conversationId: cid, visible: true } } },
  ]);
  assert.equal(hub.store.getConversationState(cid).capsuleHidden, false);
  assert.equal(settingsChanged, 2);
  assert.match(getElementById('toast-box').textContent, /已恢复显示当前对话的悬浮胶囊/);
  assert.doesNotMatch(getElementById('toast-box').textContent, /失败|404/);

  await assert.rejects(
    httpBridge.dispatchApi('POST', '/api/settings', {}, { capsuleVisibility: { conversationId: cid, visible: 'false' } }),
    (err) => err.statusCode === 400,
  );
  await httpBridge.dispatchApi('POST', '/api/settings', {}, { conversationId: cid, conversationState: { capsuleHidden: true } });
  assert.equal(hub.store.getConversationState(cid).capsuleHidden, true);
  assert.equal(settingsChanged, 3);
  await httpBridge.dispatchApi('POST', '/api/settings', {}, { conversationId: cid, settings: { capsuleHidden: false } });
  assert.equal(hub.store.getConversationState(cid).capsuleHidden, false);
  assert.equal(settingsChanged, 4);
});

test('胶囊隐藏请求失败时立即恢复当前对话 DOM，且重复点击只提交一次', async () => {
  const { context, byId, load } = createCapsuleWindow();
  context.location.pathname = '/c/current';
  const overlay = load();
  const host = byId('agy-stepcode-bridge-capsule');
  const hide = host.shadowRoot.getElementById('cap-hide');
  hide.click();
  hide.click();
  assert.equal(byId('agy-stepcode-bridge-capsule'), null);
  const queue = context.window.__AGYStepCodeBridgeConfig.rpcQueue;
  assert.equal(queue.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(queue[0].body)), { conversationId: 'current', visible: false });
  overlay.deliverRpcResponses([{ id: queue[0].id, ok: false, status: 500, error: 'temporary failure' }]);
  await until(() => byId('agy-stepcode-bridge-capsule') === host);
  assert.equal(overlay.getState().conversationStates.current.capsuleHidden, false);
  assert.ok(host.shadowRoot.getElementById('cap-hide'));
});

test('新建对话胶囊预开启、路由切换零闪烁且不误改老对话', async (t) => {
  const { hub } = createAutoSelectionHub(t);
  hub.store.updateSettings({ defaultStepCodeEnabled: false, enableWindowOverlay: true, capsuleDockMode: 'dual' });
  hub.store.setConversationPermission('capsule-pending-old', false);
  const httpBridge = new HttpBridgeServer({ hub });
  const { context, byId, load } = createCapsuleWindow();
  context.location.pathname = '/new';
  let overlay = load();
  const injector = new CdpCapsuleInjector({ hub, httpBridge });
  connectCapsuleWindow(injector, context);
  t.mock.method(injector, '_discoverTargets', async () => [{ wsUrl: 'fixture', url: context.location.href, title: 'Antigravity' }]);
  t.after(() => injector.dispose());
  await injector.syncNow();
  overlay = context.window.__AGYStepCodeBridgeOverlay;

  const shadow = byId('agy-stepcode-bridge-capsule').shadowRoot;
  const queue = () => context.window.__AGYStepCodeBridgeConfig.rpcQueue;
  assert.equal(shadow.getElementById('cap-switch').getAttribute('aria-checked'), 'false');
  shadow.getElementById('cap-switch').click();
  assert.equal(shadow.getElementById('cap-switch').getAttribute('aria-checked'), 'true');
  assert.equal(shadow.getElementById('cap-switch').getAttribute('title'), '已为新建对话预开启 StepCode（发送首条消息自动生效，点击取消）');
  assert.deepEqual(JSON.parse(JSON.stringify(queue()[0].body)), { pendingNewConversation: true, enabled: true });
  assert.doesNotMatch(shadow.getElementById('cap-label').textContent, /打开失败/);
  await injector._drainRpcQueues();
  assert.equal(hub.getPendingNewConversationAccess(), true);

  context.location.pathname = '/c/capsule-brand-new';
  context.window.navigation.dispatchEvent(new Event('currententrychange'));
  assert.equal(shadow.getElementById('cap-switch').getAttribute('aria-checked'), 'true', '切入新对话时不得先闪成关闭');
  assert.equal(overlay.getState().conversationStates['capsule-brand-new'].enabled, true);
  assert.deepEqual(JSON.parse(JSON.stringify(queue()[0].body)), {
    conversationId: 'capsule-brand-new', enabled: true, claimPending: true,
  });
  await injector._drainRpcQueues();
  assert.equal(hub.store.getConversationState('capsule-brand-new').enabled, true);
  assert.equal(hub.getPendingNewConversationAccess(), null);

  context.location.pathname = '/new';
  context.window.navigation.dispatchEvent(new Event('currententrychange'));
  shadow.getElementById('cap-switch').click();
  await injector._drainRpcQueues();
  assert.equal(hub.getPendingNewConversationAccess(), true);
  context.location.pathname = '/c/capsule-pending-old';
  context.window.navigation.dispatchEvent(new Event('currententrychange'));
  assert.equal(shadow.getElementById('cap-switch').getAttribute('aria-checked'), 'false');
  assert.equal(queue().length, 0, '切换到已有老对话不得提交认领请求');
  assert.equal(hub.store.getConversationState('capsule-pending-old').enabled, false);
  assert.equal(hub.getPendingNewConversationAccess(), true);
});

test('CDP 同步在新建对话页隔离 activeId，并只认领全新对话', async (t) => {
  const { hub } = createAutoSelectionHub(t);
  hub.store.updateSettings({ defaultStepCodeEnabled: false, enableWindowOverlay: true, capsuleDockMode: 'dual' });
  hub.store.setConversationPermission('cdp-active-other', false);
  hub.store.setConversationPermission('cdp-pending-old', false);
  hub.setActiveConversation('cdp-active-other');
  const httpBridge = new HttpBridgeServer({ hub });
  await httpBridge.dispatchApi('POST', '/api/access', {}, { pendingNewConversation: true, enabled: true });
  const { context, byId, load } = createCapsuleWindow();
  context.location.pathname = '/new';
  let overlay = load();
  const injector = new CdpCapsuleInjector({ hub, httpBridge });
  connectCapsuleWindow(injector, context);
  t.mock.method(injector, '_discoverTargets', async () => [{ wsUrl: 'fixture', url: context.location.href, title: 'Antigravity' }]);
  t.after(() => injector.dispose());

  await injector.syncNow();
  overlay = context.window.__AGYStepCodeBridgeOverlay;
  assert.equal(overlay.getState().stepcodeAccess.conversationId, null);
  assert.equal(overlay.getState().stepcodeAccess.scope, 'pending_new_conversation');
  assert.equal(overlay.getState().stepcodeAccess.enabled, true);
  assert.equal(byId('agy-stepcode-bridge-capsule').shadowRoot.getElementById('cap-switch').getAttribute('aria-checked'), 'true');

  context.location.pathname = '/c/cdp-brand-new';
  await injector.syncNow();
  assert.equal(hub.store.getConversationState('cdp-brand-new').enabled, true);
  assert.equal(hub.getPendingNewConversationAccess(), null);
  assert.equal(overlay.getState().stepcodeAccess.conversationId, 'cdp-brand-new');
  assert.equal(overlay.getState().stepcodeAccess.enabled, true);

  await httpBridge.dispatchApi('POST', '/api/access', {}, { pendingNewConversation: true, enabled: true });
  context.location.pathname = '/new';
  await injector.syncNow();
  context.location.pathname = '/c/cdp-pending-old';
  await injector.syncNow();
  assert.equal(hub.store.getConversationState('cdp-pending-old').enabled, false);
  assert.equal(hub.getPendingNewConversationAccess(), true, '老对话不得消费 pending');
  assert.equal(overlay.getState().stepcodeAccess.conversationId, 'cdp-pending-old');
  assert.equal(overlay.getState().stepcodeAccess.enabled, false);
});

test('新建对话秒发跳转时 CDP 将预开启自动晋升到全新对话', async (t) => {
  const { hub } = createAutoSelectionHub(t);
  const httpBridge = new HttpBridgeServer({ hub });
  const { context, byId, load } = createCapsuleWindow();
  context.location.pathname = '/new';
  const overlay = load();
  const injector = new CdpCapsuleInjector({ hub, httpBridge });
  connectCapsuleWindow(injector, context);
  t.after(() => injector.dispose());
  const shadow = byId('agy-stepcode-bridge-capsule').shadowRoot;

  shadow.getElementById('cap-switch').click();
  context.location.pathname = '/c/instant-new';
  await injector._drainRpcQueues();

  assert.equal(hub.store.getConversationState('instant-new').enabled, true);
  assert.equal(hub.getPendingNewConversationAccess(), null);
  assert.equal(overlay.getState().conversationStates['instant-new'].enabled, true);
  assert.equal(shadow.getElementById('cap-switch').getAttribute('aria-checked'), 'true');
  assert.doesNotMatch(shadow.getElementById('cap-label').textContent, /打开失败/);
});

test('新建对话无侧栏按钮时胶囊主体只显示短暂温和提示', async (t) => {
  const { context, byId, load } = createCapsuleWindow();
  context.location.pathname = '/new';
  const overlay = load();
  t.after(() => overlay.dispose());
  const shadow = byId('agy-stepcode-bridge-capsule').shadowRoot;
  shadow.getElementById('cap-btn').click();
  assert.match(shadow.getElementById('cap-label').textContent, /发消息后可开面板/);
  assert.doesNotMatch(shadow.getElementById('cap-label').textContent, /打开失败/);
  assert.match(shadow.getElementById('cap-btn').getAttribute('title'), /发送首条消息后可打开右侧 StepCode Bridge 面板/);
  await delay(2900);
  assert.doesNotMatch(shadow.getElementById('cap-label').textContent, /发消息后可开面板|打开失败/);
});

test('胶囊闲置与运行态展示智选、上限和实际档位', (t) => {
  const { context, byId, load } = createCapsuleWindow();
  context.location.pathname = '/c/current';
  const overlay = load();
  t.after(() => overlay.dispose());
  const root = byId('agy-stepcode-bridge-capsule').shadowRoot.getElementById('root');
  const effective = {
    model: 'step-5', reasoningEffort: 'high', agentAutoModel: true, agentAutoReasoningEffort: true,
    maxAutoReasoningEffort: 'xhigh', source: 'agent_auto', autoSelected: { model: true, effort: true },
  };
  const smart = {
    ...overlay.getState(),
    settings: { uiTheme: 'light', defaultModel: AGENT_AUTO, defaultReasoningEffort: AGENT_AUTO, autoMaxReasoningEffort: 'xhigh' },
    conversationStates: { current: { enabled: true, updatedAt: Date.now(), effectiveModel: 'step-5', effectiveReasoningEffort: 'high', ...effective } },
    stepcodeAccess: { conversationId: 'current', enabled: true }, effectiveDefaults: effective,
    activeJobs: [], history: [], recentFailures: [], quota: null,
  };
  overlay.updateState(smart);
  assert.match(root.innerHTML, /<span id="cap-label">StepCode · 智选<\/span>/);
  assert.match(root.innerHTML, /<span class="pill-tag">智选≤xhigh<\/span>/);
  assert.match(root.innerHTML, /Gemini 智能选型/);
  assert.doesNotMatch(root.innerHTML, /__agent_auto__/);
  overlay.updateState({ ...smart, activeJobs: [{
    jobId: 'smart-running', conversationId: 'current', model: 'step-5', reasoningEffort: 'high', durationMs: 8000,
    startedAt: new Date().toISOString(), phase: 'thinking', selectionSource: 'agent_auto', autoSelected: { model: true, effort: true },
  }] });
  assert.match(root.innerHTML, /<span id="cap-label">StepCode · step-5 · 8\.0s<\/span>/);
  assert.match(root.innerHTML, /<span class="pill-tag">智选 high<\/span>/);
  assert.match(root.innerHTML, /Gemini 智能选型/);
  assert.doesNotMatch(root.innerHTML, /__agent_auto__/);
});

test('胶囊显示品牌图标、模型短名、思考档位和对应额度', () => {
  const { load, byId } = createCapsuleWindow();
  const overlay = load();
  const root = byId('agy-stepcode-bridge-capsule').shadowRoot.getElementById('root');
  const asset = readFileSync(join(PLUGIN_ROOT, 'assets/logo.svg'), 'utf8');
  const path = asset.match(/<path [^>]*\bd="([^"]+)"/)[1];
  assert.equal(path, 'M8.762 19.614H4.376v-4.386h4.386v4.386zm5.423 0H9.798v-4.386h4.387v4.386zm0-5.42H9.798V9.81h4.387v4.386zm0-5.418H9.798V4.39h4.387v4.386zm5.422-.004h-4.386V4.386h4.386v4.386z');
  assert.match(asset, /transform="translate\(10, 10\) scale\(4\.5\)"/);
  assert.match(asset, /<circle cx="12" cy="12" r="11\.7" fill="#000000"/);
  assert.match(asset, /<path fill="#FFFFFF"/);
  assert.doesNotMatch(asset, /<rect\b|linearGradient/i);
  assert.doesNotMatch(readFileSync(join(PLUGIN_ROOT, 'sidecars/panel/overlay-client.js'), 'utf8'), /<rect\b|linearGradient/i);
  const base = { ...overlay.getState(), settings: { uiTheme: 'light', defaultModel: 'stepfun/step-5', defaultReasoningEffort: 'max' } };
  const current = { conversationId: 'current', model: 'stepfun/step-5', reasoningEffort: 'max', durationMs: 2400 };
  overlay.updateState({ ...base, quota: { available: true, primary: { remainingPercent: 90 } } });
  assert.match(root.innerHTML, /class="pill-wrap"/);
  assert.match(root.innerHTML, /aria-checked="false"/);
  assert.match(root.innerHTML, /○ 关/);
  assert.ok(root.innerHTML.includes('d="' + path + '"'));
  assert.match(root.innerHTML, /<svg class="brand-icon" width="14" height="14" viewBox="0 0 24 24"/);
  assert.match(root.innerHTML, /<circle cx="12" cy="12" r="11\.6" fill="#000000"/);
  assert.match(root.innerHTML, /class="pill-quota">余 90%<\/span>\s*<\/button>\s*<button [^>]*id="cap-refresh"/);
  assert.match(root.innerHTML, /<span id="cap-label">StepCode · step-5<\/span>\s*<span class="pill-tag">max<\/span>\s*<span class="pill-quota">余 90%<\/span>/);
  overlay.updateState({ ...base, settings: { ...base.settings, uiTheme: 'dark' },
    conversationStates: { current: { enabled: true } }, quota: { available: true, unlimited: true }, activeJobs: [current] });
  assert.match(root.innerHTML, /● 开/);
  assert.match(root.innerHTML, /class="brand-icon running"/);
  assert.match(root.innerHTML, /class="pill-wrap running"/);
  assert.match(root.innerHTML, /<span id="cap-label">StepCode · step-5 · 2\.4s<\/span>/);
  assert.match(root.innerHTML, /class="pill-quota">无限</);
  const failed = { conversationId: 'current', status: 'failed', finishedAt: new Date().toISOString() };
  overlay.updateState({ ...base, history: [failed] });
  assert.match(root.innerHTML, /class="pill-wrap failed"/);
  overlay.updateState({ ...base, history: [{ ...failed, finishedAt: new Date(Date.now() - 31_000).toISOString() }] });
  assert.match(root.innerHTML, /class="pill-wrap"/);
  assert.match(root.innerHTML, /class="pill-quota"><\/span>/);
  overlay.dispose();
});

test('慢速额度刷新不阻塞开关，切换对话后丢弃旧额度', async (t) => {
  const { context, byId, load } = createCapsuleWindow();
  let finishRefresh;
  const calls = [];
  const hub = {
    privacy: { text: (s) => s },
    getModelsAndQuota(options) {
      calls.push(options);
      return new Promise((resolve) => { finishRefresh = resolve; });
    },
    setConversationAccess({ conversationId, enabled }) {
      return { stepcodeAccess: { conversationId, enabled }, conversationStates: { [conversationId]: { enabled } } };
    },
  };
  const injector = new CdpCapsuleInjector({ hub, httpBridge: new HttpBridgeServer({ hub }) });
  connectCapsuleWindow(injector, context);
  t.after(() => injector.dispose());
  const overlay = load();
  const deliver = t.mock.method(overlay, 'deliverRpcResponses');
  const shadow = byId('agy-stepcode-bridge-capsule').shadowRoot;
  shadow.getElementById('cap-refresh').click();
  const pending = injector._drainRpcQueues();
  await until(() => finishRefresh);
  assert.deepEqual(calls, [{ force: true, forceRefresh: true, conversationId: 'current' }]);
  shadow.getElementById('cap-switch').click();
  await injector._drainRpcQueues();
  assert.equal(deliver.mock.calls[0].arguments[0][0].data.stepcodeAccess.enabled, true);
  context.location.pathname = '/c/next';
  overlay.updateState({ ...overlay.getState(), quota: { available: true, primary: { remainingPercent: 75 } } });
  finishRefresh({ quota: { available: true, primary: { remainingPercent: 88 } } });
  await pending;
  assert.equal(overlay.getState().quota.primary.remainingPercent, 75);
  assert.equal(shadow.getElementById('cap-refresh').disabled, false);

  const queue = context.window.__AGYStepCodeBridgeConfig.rpcQueue;
  queue.push({ id: 'old-route', method: 'POST', path: '/api/refresh', body: { conversationId: 'current' } },
    { id: 'wrong-method', method: 'GET', path: '/api/refresh' },
    { id: 'other-route', method: 'POST', path: '/api/run' });
  await injector._drainRpcQueues();
  assert.equal(calls.length, 1);
  assert.ok(deliver.mock.calls.slice(-3).every((call) => call.arguments[0][0].ok === false));
});

test('UI 静态契约使用 AGY 宿主变量、细线组件与受限动效', () => {
  const html = readFileSync(join(PLUGIN_ROOT, 'sidecars/panel/web/index.html'), 'utf8');
  const css = readFileSync(join(PLUGIN_ROOT, 'sidecars/panel/web/styles.css'), 'utf8');
  const overlay = readFileSync(join(PLUGIN_ROOT, 'sidecars/panel/overlay-client.js'), 'utf8');
  assert.match(html, /<meta name="color-scheme" content="light dark"\s*\/>/);
  assert.match(html, /正在连接 StepCode Bridge\.\.\./);
  assert.match(css, /color-scheme:\s*light dark/);
  assert.match(css, /accent-color:\s*var\(--cb-accent\)/);
  assert.match(css, /scrollbar-color:\s*var\(--cb-scrollbar-thumb\) transparent/);
  for (const token of ['background', 'card', 'card-border', 'foreground', 'muted-foreground', 'primary']) {
    assert.ok(css.includes(`var(--${token}`), `missing host token ${token}`);
  }
  assert.match(css, /:root\[data-cb-theme="light"\]/);
  assert.match(css, /:root\[data-cb-theme-pref="light"\]/);
  assert.match(css, /:root\[data-cb-theme-pref="dark"\]/);
  assert.match(css, /@supports not \(scrollbar-color: auto\)\s*\{\s*\*\s*\{\s*scrollbar-width:\s*auto;/s);
  assert.match(css, /\.tabs\s*\{[^}]*flex-wrap:\s*nowrap;[^}]*overflow-x:\s*auto;[^}]*scrollbar-width:\s*none;/s);
  assert.match(css, /\[aria-selected="true"\]::after\s*\{[^}]*border-block-end:\s*2px solid var\(--cb-accent\)/s);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  assert.doesNotMatch(css, /transition\s*:\s*all/i);
  assert.doesNotMatch(overlay, /transition\s*:\s*all/i);
  assert.doesNotMatch(`${html}\n${css}\n${overlay}`, /—/);
  assert.match(overlay, /height:\s*24px/);
  assert.match(overlay, /rgba\(255, 255, 255, 0\.05\)/);
  assert.match(overlay, /rgba\(15, 23, 42, 0\.035\)/);
  assert.match(overlay, /\.pill-switch\.is-on\s*\{[^}]*background:\s*var\(--cb-on-bg\)/s);
  assert.doesNotMatch(overlay, /<rect\b|linearGradient/i);
});

function createSidecarWindow(conversationId, fetch, { clipboard, tab = 'monitor' } = {}) {
  const dom = createMarkupFixture();
  const app = dom.create('app');
  const document = {
    documentElement: dom.create('html'), getElementById: dom.getElementById,
    querySelectorAll: (selector) => app.querySelectorAll(selector), activeElement: null,
  };
  const window = Object.assign(new EventTarget(), {
    location: new URL('http://localhost/panel/'), sidecar: { conversationId, fetch },
  });
  let poll;
  const source = readFileSync(join(PLUGIN_ROOT, 'sidecars', 'panel', 'web', 'app.js'), 'utf8')
    .replace("let activeTab = 'monitor';", `let activeTab = ${JSON.stringify(tab)};`);
  runInNewContext(source, {
    document, window, URL, URLSearchParams, performance, navigator: clipboard ? { clipboard } : undefined,
    setTimeout: () => 0, clearTimeout() {},
    setInterval(fn) { poll = fn; return 1; },
  });
  return { app, document, getElementById: dom.getElementById, poll: () => poll() };
}

test('监控面板点击刷新额度后显示新余额，查询期间避免重复提交，失败可重试', async () => {
  const cid = 'panel-conversation';
  const state = { settings: { uiTheme: 'light' }, models: [], effectiveDefaults: {}, conversationId: cid,
    conversationActiveJobs: [], conversationHistory: [],
    quota: { available: true, currency: 'CNY', remaining: 904.08, primary: { remainingPercent: 90 } } };
  const posts = [], polls = [];
  let reply;
  const { app, getElementById, poll } = createSidecarWindow(cid, async (path, { method, body }) => {
    if (path === '/api/refresh') {
      posts.push({ method, body: JSON.parse(body) });
      return new Promise((resolve) => { reply = resolve; });
    }
    const url = new URL(path, 'http://localhost');
    assert.equal(url.pathname, '/api/state');
    polls.push(url.searchParams.get('conversationId'));
    return Response.json(state);
  });
  const button = () => getElementById('wb-refresh-quota');
  const control = () => getElementById('mon-control-slot').innerHTML;
  const toast = () => getElementById('toast-box').textContent || '';
  await until(button);
  assert.equal(getElementById('tab-content').getAttribute('data-layout'), 'monitor');
  assert.match(app.innerHTML, /<img src="\/logo\.svg" width="22" height="22" alt="StepFun" style="flex-shrink:0;background:transparent;border:none;"/);
  assert.match(control(), /余 90% · [¥￥]904\.08/);
  const first = button();
  first.click();
  assert.ok(first.disabled);
  assert.equal(first.textContent, '刷新中…');
  state.settings.defaultReasoningEffort = 'high';
  poll();
  await until(() => button() !== first);
  assert.ok(button().disabled);
  button().click();
  getElementById('btn-refresh-top').click();
  assert.deepEqual(posts, [{ method: 'POST', body: { conversationId: cid } }]);
  const before = polls.length;
  state.quota = { ...state.quota, remaining: 884.08, primary: { remainingPercent: 88 } };
  reply(Response.json({ quota: state.quota }));
  await until(() => toast() === '已刷新最新费用额度');
  assert.equal(polls.length, before + 1);
  assert.ok(polls.every((target) => target === cid));
  assert.match(control(), /余 88% · [¥￥]884\.08/);
  assert.equal(button().disabled, false);
  button().click();
  reply(Response.json({ error: '费用服务暂不可用' }, { status: 503 }));
  await until(() => toast().includes('费用服务暂不可用'));
  assert.equal(button().disabled, false);
  assert.equal(button().textContent, '↻ 刷新额度');
});

test('侧栏顶栏显示三个标签与刷新，闪电显示连接结果，主题在模型设置生效', async () => {
  const cid = 'panel-conversation';
  const quota = { available: true, primary: { remainingPercent: 88 } };
  const state = { settings: { uiTheme: 'light' }, conversationId: cid, conversationActiveJobs: [], conversationHistory: [] };
  const posts = [];
  let reply, resumePoll, holdPoll = false;
  const { app, document, getElementById } = createSidecarWindow(cid, async (path, { method, body }) => {
    if (method === 'POST') posts.push({ path, body: JSON.parse(body) });
    if (path === '/api/test-connection') return new Promise((resolve) => { reply = resolve; });
    if (path === '/api/settings') {
      state.settings = JSON.parse(body).settings;
      return Response.json({ settings: state.settings });
    }
    assert.match(path, /\/api\/state\?.*conversationId=panel-conversation/);
    if (holdPoll) {
      holdPoll = false;
      return new Promise((resolve) => { resumePoll = () => resolve(Response.json(state)); });
    }
    return Response.json(state);
  });
  await until(() => getElementById('mon-control-slot')?.firstChild);
  const header = app.innerHTML.match(/<header\b[\s\S]+?<\/header>/)[0];
  assert.deepEqual(Array.from(header.matchAll(/<button[^>]*data-tab="([^"]+)"[^>]*>([^<]+)<\/button>/g), (m) => m.slice(1)), [
    ['monitor', '实时监控'], ['history', '调用记录'], ['settings', '模型设置'],
  ]);
  assert.match(header, /id="btn-refresh-top">刷新<\/button>/);
  assert.match(header, /role="tablist" aria-label="面板视图"/);
  assert.match(header, /aria-selected="true"[^>]*data-tab="monitor"/);
  assert.doesNotMatch(header, /btn-theme-cycle|data-tab="quick"/);
  assert.match(header, /<img src="\/logo\.svg"[^>]*>\s*<button[^>]*id="btn-test-conn"[\s\S]*?<\/button>\s*<div class="brand-text">/);
  assert.equal(getElementById('btn-refresh-top').textContent, '刷新');
  assert.equal(document.documentElement.getAttribute('data-cb-theme-pref'), 'light');
  const access = getElementById('access-banner').innerHTML;
  assert.match(access, /class="access-dot"/);
  assert.match(access, /id="btn-toggle-stepcode"[^>]*>已关闭<\/button>/);
  assert.doesNotMatch(access, /access-desc|已关闭 · 已拦截|border:\s*2px/);
  assert.equal((access.match(/#panel-co/g) || []).length, 1);
  assert.equal(getElementById('set-theme'), null);

  const bolt = getElementById('btn-test-conn');
  const toast = getElementById('toast-box');
  bolt.click();
  bolt.click();
  assert.ok(bolt.disabled && bolt.classList.contains('is-testing'));
  assert.equal(bolt.getAttribute('aria-busy'), 'true');
  assert.deepEqual(posts, [{ path: '/api/test-connection', body: { conversationId: cid } }]);
  holdPoll = true;
  state.quota = quota;
  state.diagnostics = { connected: true };
  reply(Response.json({
    ok: true, model: 'step-5', reasoningEffort: 'max', apiLatencyMs: 210, rpcConnected: true, quota,
    message: '连接正常 · step-5 / max · 210ms',
  }));
  await until(() => resumePoll);
  assert.match(getElementById('mon-control-slot').innerHTML, /余 88%/);
  assert.match(getElementById('top-sub').textContent, /RPC 已连接/);
  resumePoll();
  await until(() => bolt.classList.contains('is-ok'));
  assert.equal(toast.textContent, '⚡ 连接正常 · step-5 / max · 210ms');
  assert.equal(bolt.getAttribute('aria-busy'), 'false');
  assert.equal(bolt.disabled, false);

  bolt.click();
  reply(Response.json({ ok: false, error: '模型接口鉴权失败（HTTP 401）' }));
  await until(() => bolt.classList.contains('is-err'));
  assert.match(toast.textContent, /⚡ 连接失败.*HTTP 401/);
  assert.ok(!bolt.disabled && !bolt.classList.contains('is-ok'));

  const tabClick = new Event('click');
  Object.defineProperty(tabClick, 'target', { value: { closest: () => ({ getAttribute: () => 'settings' }) } });
  getElementById('tab-nav').dispatchEvent(tabClick);
  const theme = getElementById('set-theme');
  assert.ok(theme);
  theme.value = 'dark';
  theme.dispatchEvent(new Event('change'));
  await until(() => document.documentElement.getAttribute('data-cb-theme') === 'dark');
  assert.equal(document.documentElement.getAttribute('data-cb-theme-pref'), 'dark');
  assert.deepEqual(posts.at(-1), { path: '/api/settings', body: { settings: { uiTheme: 'dark' } } });
});

test('右侧面板无对话 ID 时可预开启和取消新建对话 StepCode', async (t) => {
  const { hub } = createAutoSelectionHub(t);
  hub.warmMetadata = async () => ({});
  const httpBridge = new HttpBridgeServer({ hub });
  const panelState = await hub.getState({ view: 'monitor' });
  const posts = [];
  const { getElementById } = createSidecarWindow(null, async (path, { method, body } = {}) => {
    if (method === 'POST') {
      const payload = JSON.parse(body);
      posts.push({ path, body: payload });
      const result = await httpBridge.dispatchApi(method, path, {}, payload);
      Object.assign(panelState, result);
      return Response.json(result);
    }
    return Response.json(panelState);
  });

  await until(() => getElementById('btn-toggle-stepcode'));
  assert.equal(getElementById('btn-toggle-stepcode').disabled, false);
  assert.match(getElementById('access-banner').innerHTML, /新建对话（发送后生效）/);
  assert.equal(getElementById('btn-toggle-stepcode').getAttribute('aria-checked'), 'false');
  getElementById('btn-toggle-stepcode').click();
  await until(() => getElementById('btn-toggle-stepcode')?.getAttribute('aria-checked') === 'true');
  assert.deepEqual(posts[0], { path: '/api/access', body: { pendingNewConversation: true, enabled: true } });
  assert.equal(hub.getPendingNewConversationAccess(), true);
  assert.match(getElementById('toast-box').textContent, /已为新建对话预开启 StepCode，发送首条消息后生效/);

  getElementById('btn-toggle-stepcode').click();
  await until(() => getElementById('btn-toggle-stepcode')?.getAttribute('aria-checked') === 'false');
  assert.deepEqual(posts[1], { path: '/api/access', body: { pendingNewConversation: true, enabled: false } });
  assert.equal(hub.getPendingNewConversationAccess(), null);
  assert.match(getElementById('toast-box').textContent, /已取消新建对话的 StepCode 预开启/);
});

test('右侧面板展示实时、均速、峰值与历史速度', async () => {
  const cid = 'panel-speed';
  const activeJob = {
    jobId: 'active-speed', conversationId: cid, status: 'running', phase: 'streaming',
    model: 'step-5', reasoningEffort: 'max', sandbox: 'workspace-write', durationMs: 18000,
    updatedAt: new Date().toISOString(), prompt: 'speed', liveText: 'streaming',
    speed: { liveTokPerSec: 58.4, avgTokPerSec: 52, peakTokPerSec: 61.2 },
    tokenUsage: { inputTokens: 10, cachedInputTokens: 2, outputTokens: 100, totalTokens: 110 },
  };
  const historyJob = {
    ...activeJob, jobId: 'done-speed', status: 'completed', phase: 'completed', durationMs: 20000,
    finishedAt: new Date().toISOString(), speed: { liveTokPerSec: 0, avgTokPerSec: 52, peakTokPerSec: 61.2 },
  };
  const state = {
    settings: { uiTheme: 'light' }, models: [], diagnostics: { connected: true },
    effectiveDefaults: { model: 'step-5', reasoningEffort: 'max' }, conversationId: cid,
    conversationActiveJobs: [activeJob], conversationHistory: [historyJob],
    activeJobs: [activeJob], history: [historyJob],
    conversationGroups: [{ conversationId: cid, state: { conversationId: cid, title: 'Speed' },
      activeJobs: [activeJob], history: [historyJob], historyCount: 1, updatedAt: Date.now() }],
  };
  const { getElementById, poll } = createSidecarWindow(cid, async (path) => {
    if (path.startsWith('/api/job?')) return Response.json({ job: path.includes('done-speed') ? historyJob : activeJob });
    assert.match(path, /\/api\/state\?/);
    return Response.json(state);
  });
  const clickTab = (tab) => {
    const event = new Event('click');
    Object.defineProperty(event, 'target', { value: { closest: () => ({ getAttribute: () => tab }) } });
    getElementById('tab-nav').dispatchEvent(event);
  };

  await until(() => getElementById('mon-active-slot')?.innerHTML.includes('58 tok/s'));
  assert.match(getElementById('top-sub').textContent, /运行中 1 项 · ⚡ 58 tok\/s/);
  assert.match(getElementById('mon-active-slot').innerHTML, /⚡ 58 tok\/s/);
  await until(() => getElementById('mon-inspector-slot').innerHTML.includes('58.4 tok/s'));
  assert.match(getElementById('mon-inspector-slot').innerHTML, /均速 52\.0 tok\/s/);

  activeJob.speed.liveTokPerSec = 6.5;
  activeJob.updatedAt = new Date(Date.now() + 1000).toISOString();
  poll();
  await until(() => getElementById('top-sub').textContent.includes('6.5 tok/s'));
  await until(() => getElementById('mon-inspector-slot').innerHTML.includes('6.5 tok/s'));

  clickTab('history');
  await until(() => getElementById('hist-list-slot')?.innerHTML.includes('52 tok/s'));
  assert.match(getElementById('hist-list-slot').innerHTML, /⚡ 6\.5 tok\/s/);
  assert.match(getElementById('hist-list-slot').innerHTML, /52 tok\/s/);

  state.conversationActiveJobs = [];
  state.activeJobs = [];
  state.conversationGroups[0].activeJobs = [];
  clickTab('monitor');
  await until(() => getElementById('top-sub').textContent.includes('空闲'));
  await until(() => getElementById('mon-inspector-slot').innerHTML.includes('⚡ 均速 52.0 tok/s'));
  assert.match(getElementById('mon-inspector-slot').innerHTML, /峰值 61 tok\/s/);
});

test('任务详情兼容旧历史 Token 记录并格式化缓存百分比', async () => {
  const cid = 'panel-cache';
  const job = {
    jobId: 'cache-job', conversationId: cid, status: 'completed', phase: 'completed',
    model: 'step-5', reasoningEffort: 'max', durationMs: 1000, updatedAt: new Date().toISOString(),
    prompt: 'cache', responseText: 'done',
    tokenUsage: { inputTokens: 738388, cachedInputTokens: 24478720, cacheWriteTokens: 0, outputTokens: 80042, totalTokens: 25297150 },
  };
  const state = {
    settings: { uiTheme: 'light' }, conversationId: cid,
    conversationActiveJobs: [], conversationHistory: [job], activeJobs: [], history: [job],
    conversationGroups: [{ conversationId: cid, state: { conversationId: cid, title: 'Cache' },
      activeJobs: [], history: [job], historyCount: 1, updatedAt: Date.now() }],
  };
  const { getElementById, poll } = createSidecarWindow(cid, async (path) => {
    if (path.startsWith('/api/job?')) return Response.json({ job });
    assert.match(path, /\/api\/state\?/);
    return Response.json(state);
  });
  const inspector = () => getElementById('mon-inspector-slot')?.innerHTML || '';

  await until(() => inspector().includes('缓存 97.1%'));
  assert.match(inspector(), /Tokens: 输入 25217108 \(缓存 97\.1%\) \/ 输出 80042 · 总计 25297150/);
  assert.match(inspector(), /title="未命中输入 738,388 · 缓存命中 24,478,720"/);

  job.tokenUsage = { inputTokens: 100, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 20, totalTokens: 120 };
  job.updatedAt = new Date(Date.now() + 1000).toISOString();
  poll();
  await until(() => inspector().includes('缓存 0%'));

  job.tokenUsage = { inputTokens: 2000, cachedInputTokens: 1, cacheWriteTokens: 0, outputTokens: 0, totalTokens: 2001 };
  job.updatedAt = new Date(Date.now() + 2000).toISOString();
  poll();
  await until(() => inspector().includes('缓存 &lt;0.1%'));

  job.tokenUsage = { inputTokens: 0, cachedInputTokens: 100, cacheWriteTokens: 0, outputTokens: 10, totalTokens: 110 };
  job.updatedAt = new Date(Date.now() + 3000).toISOString();
  poll();
  await until(() => inspector().includes('缓存 100%'));
});

test('费用与额度卡片显示缓存读取占比', async () => {
  const cid = 'panel-quota';
  const state = {
    settings: { uiTheme: 'light' }, conversationId: cid, conversationActiveJobs: [], conversationHistory: [],
    quota: { available: true, currency: 'CNY', remaining: 90, total: 100, primary: { remainingPercent: 90 },
      totalCalls: 7, totalTokens: 1000, reasoningTokens: 4, cacheReadTokens: 922 },
  };
  const { getElementById } = createSidecarWindow(cid, async (path) => {
    assert.match(path, /\/api\/state\?/);
    return Response.json(state);
  });
  await until(() => getElementById('mon-control-slot'));
  const event = new Event('click');
  Object.defineProperty(event, 'target', { value: { closest: () => ({ getAttribute: () => 'settings' }) } });
  getElementById('tab-nav').dispatchEvent(event);
  await until(() => getElementById('refresh-quota'));
  assert.match(getElementById('tab-content').innerHTML, /缓存读取 <b>922<\/b> \(92\.2%\)/);
});

test('模型设置移除重复工作台并收起本地诊断', async () => {
  const cid = 'panel-settings-dedup';
  const state = {
    settings: { uiTheme: 'light', syncToConfigToml: true },
    models: [],
    diagnostics: { connected: true, workerCount: 2 },
    conversationId: cid,
    conversationActiveJobs: [],
    conversationHistory: [],
    threads: [],
  };
  const { getElementById } = createSidecarWindow(cid, async () => Response.json(state), { tab: 'settings' });
  await until(() => getElementById('refresh-quota'));
  const html = getElementById('tab-content').innerHTML;
  assert.doesNotMatch(html, /wb-model-sel|wb-effort-sel|wb-quick-auto|mon-control-slot/);
  assert.equal(getElementById('wb-model-sel'), null);
  assert.match(html, /新对话默认模型与开关/);
  assert.ok(html.indexOf('id="set-autosync"') < html.indexOf('界面外观与运行策略'));
  assert.match(html, /自动（跟随 Antigravity 宿主）/);
  assert.match(html, /深色主题/);
  assert.match(html, /浅色主题/);
  assert.match(html, /<details class="card diag-details" data-detail-key="local-diagnostics"\s*>/);
  assert.match(html, /RPC 已连接 · 2 Workers/);
  assert.match(html, /id="diag-pre"/);
});

test('任务详情展示首字、1M 上下文与按文件补丁并支持复制', async () => {
  const cid = 'panel-metrics';
  const patch = 'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new\n';
  const job = {
    jobId: 'metrics-job', conversationId: cid, status: 'completed', phase: 'completed',
    model: 'step-5', reasoningEffort: 'max', durationMs: 2000, updatedAt: new Date().toISOString(),
    prompt: 'metrics', responseText: 'done', ttftMs: 1234,
    tokenUsage: { inputTokens: 160000, outputTokens: 1000, totalTokens: 161000, cost: 0.02, costCurrency: 'CNY', costScope: 'turn',
      contextUsage: { tokens: 160000, contextWindow: 1_000_000, percent: 16 } },
    fileDiffs: [{ path: 'a.txt', status: 'M', added: 1, removed: 1, patch, untracked: false, truncated: false },
      { path: 'b.txt', status: '??', added: 1, removed: 0, patch: '+preview', untracked: true, previewOnly: true, truncated: true }],
    steps: [{ stepId: 'read-1', kind: 'tool', label: 'read', ts: new Date().toISOString(), detail: 'source' }],
  };
  const state = {
    settings: { uiTheme: 'light' }, models: [], diagnostics: { connected: true }, conversationId: cid,
    conversationActiveJobs: [], conversationHistory: [job], activeJobs: [], history: [job],
    conversationGroups: [{ conversationId: cid, state: { conversationId: cid, title: 'Metrics' },
      activeJobs: [], history: [job], historyCount: 1, updatedAt: Date.now() }],
  };
  let copied = '';
  const { getElementById, poll } = createSidecarWindow(cid, async (path) => {
    if (path.startsWith('/api/job?')) return Response.json({ job });
    return Response.json(state);
  }, { clipboard: { writeText: async (text) => { copied = text; } } });
  const inspector = () => getElementById('mon-inspector-slot')?.innerHTML || '';
  await until(() => inspector().includes('首字 1.2s'));
  assert.match(inspector(), /上下文 160k \/ 1M \(16%\)/);
  assert.match(inspector(), /单次花费/);
  assert.match(inspector(), /a\.txt/);
  assert.match(inspector(), /复制补丁/);
  assert.match(inspector(), /复制预览/);
  assert.match(inspector(), /data-detail-key="step:metrics-job:read-1"/);
  assert.match(inspector(), /class="inspector-disclosures"/);
  assert.doesNotMatch(inspector(), /id="btn-copy-reply"/);
  assert.equal((inspector().match(/id="btn-copy-reply-bottom"/g) || []).length, 1);
  assert.doesNotMatch(inspector(), /📋|tl-chevron/);
  getElementById('diff-copy-0').click();
  await until(() => copied.includes('diff --git'));
  assert.equal(copied, patch);
  job.tokenUsage.costScope = 'session';
  job.updatedAt = new Date(Date.now() + 1000).toISOString();
  poll();
  await until(() => inspector().includes('会话累计花费'));
  assert.doesNotMatch(inspector(), /单次花费/);
});

test('任务详情与全局悬浮栈支持双向跳转，回顶后流式轮询不再吸底', async () => {
  const cid = 'panel-scroll';
  const job = {
    jobId: 'scroll-job', conversationId: cid, status: 'running', phase: 'streaming',
    model: 'step-5', reasoningEffort: 'max', durationMs: 1000, updatedAt: new Date().toISOString(),
    prompt: 'scroll', liveText: 'first reply',
  };
  const state = {
    settings: { uiTheme: 'light', enableWindowOverlay: true, capsuleDockMode: 'dual' },
    models: [], diagnostics: { connected: true }, effectiveDefaults: {}, conversationId: cid,
    conversationActiveJobs: [job], activeJobs: [job], conversationHistory: [], history: [job],
  };
  let copied = '';
  const { app, document, getElementById, poll } = createSidecarWindow(cid, async (path) => {
    if (path.startsWith('/api/job?')) return Response.json({ job });
    return Response.json(state);
  }, { clipboard: { writeText: async (text) => { copied = text; } } });
  const inspector = () => getElementById('mon-inspector-slot')?.innerHTML || '';
  await until(() => inspector().includes('btn-inspector-top'));
  assert.match(app.innerHTML, /class="scroll-fab-stack"/);
  assert.match(inspector(), /id="btn-copy-reply-bottom"[^>]*>复制回复<\/button>/);
  assert.match(inspector(), /id="btn-inspector-top"[^>]*>↑ 到顶部<\/button>/);

  const page = document.documentElement;
  const reply = () => document.querySelectorAll('[data-scroll-key^="reply-pre:"]')[0];
  Object.assign(page, { scrollHeight: 2000, clientHeight: 800, scrollTop: 1500 });
  Object.assign(reply(), { scrollHeight: 1000, clientHeight: 300, scrollTop: 900 });
  app.dispatchEvent(new Event('scroll'));
  assert.equal(getElementById('btn-scroll-top').hidden, false);
  assert.equal(getElementById('btn-scroll-bottom').hidden, true);

  getElementById('btn-inspector-top').click();
  assert.equal(page.scrollTop, 0);
  assert.equal(reply().scrollTop, 0);
  assert.equal(getElementById('btn-scroll-top').hidden, true);
  assert.equal(getElementById('btn-scroll-bottom').hidden, false);

  Object.assign(page, { scrollTop: 1500 });
  Object.assign(reply(), { scrollTop: 900 });
  app.dispatchEvent(new Event('scroll'));
  getElementById('btn-scroll-top').click();
  assert.equal(page.scrollTop, 0);
  assert.equal(reply().scrollTop, 0);

  job.liveText = 'first reply with streamed continuation';
  job.updatedAt = new Date(Date.now() + 1000).toISOString();
  poll();
  await until(() => inspector().includes('streamed continuation'));
  assert.equal(page.scrollTop, 0, 'stream polling must not pull a reader back to the bottom');
  assert.equal(reply().scrollTop, 0);
  assert.equal(getElementById('btn-scroll-bottom').hidden, false);

  getElementById('btn-scroll-bottom').click();
  assert.equal(page.scrollTop, page.scrollHeight);
  assert.equal(reply().scrollTop, reply().scrollHeight);
  assert.equal(getElementById('btn-scroll-bottom').hidden, true);
  getElementById('btn-copy-reply-bottom').click();
  await until(() => copied === job.liveText);
});

test('面板切换同名模型时隐藏异源额度并校验端点预览', async () => {
  const cid = 'quota-provider-panel';
  const state = {
    settings: { uiTheme: 'light' }, conversationId: cid, configDefaults: { defaultProvider: 'stepfun' },
    models: [{ id: 'step-5', provider: 'stepfun', fullId: 'stepfun/step-5' }, { id: 'step-5', provider: 'other', fullId: 'other/step-5' }],
    conversationState: { conversationId: cid, model: 'stepfun/step-5' },
    effectiveDefaults: { provider: 'stepfun', modelId: 'step-5' }, providerConfig: { provider: 'stepfun', baseUrl: 'https://first.example.invalid/v1' },
    conversationActiveJobs: [], conversationHistory: [],
    quota: { available: true, provider: 'stepfun', primary: { remainingPercent: 79 } },
  };
  let requestedModel;
  const { getElementById, poll } = createSidecarWindow(cid, async (path, { body }) => {
    if (path === '/api/settings') {
      requestedModel = JSON.parse(body).conversationState.model;
      state.conversationState = { conversationId: cid, model: requestedModel };
      state.effectiveDefaults = { provider: 'other', modelId: 'step-5' };
      state.providerConfig = { provider: 'other', baseUrl: 'https://second.example.invalid/v1' };
      return Response.json({ conversationState: state.conversationState, effectiveDefaults: state.effectiveDefaults });
    }
    return Response.json(state);
  });
  const controls = () => getElementById('mon-control-slot')?.innerHTML || '';
  await until(() => controls().includes('余 79%'));
  assert.match(controls(), /value="stepfun\/step-5"/);
  assert.match(controls(), /value="other\/step-5"/);
  const model = getElementById('wb-model-sel');
  model.value = 'other/step-5';
  model.dispatchEvent(new Event('change'));
  await until(() => controls().includes('正在查询额度'));
  assert.equal(requestedModel, 'other/step-5');
  assert.doesNotMatch(controls(), /余 79%/);
  state.quota = { available: true, provider: 'other', primary: { remainingPercent: 31 } };
  poll();
  await until(() => controls().includes('余 31%'));

  const event = new Event('click');
  Object.defineProperty(event, 'target', { value: { closest: () => ({ getAttribute: () => 'settings' }) } });
  getElementById('tab-nav').dispatchEvent(event);
  const baseInput = getElementById('provider-base-url');
  const costInput = getElementById('provider-cost-url');
  baseInput.value = 'https://second.example.invalid/v1/responses/';
  costInput.value = 'https://billing.example.invalid/cost';
  costInput.dispatchEvent(new Event('input'));
  assert.equal(getElementById('provider-models-preview').textContent, 'https://second.example.invalid/v1/models');
  assert.match(getElementById('provider-origin-warning').textContent, /billing\.example\.invalid/);
  const secretInUrl = randomUUID();
  costInput.value = `https://billing.example.invalid/cost?access_token=${secretInUrl}`;
  costInput.dispatchEvent(new Event('input'));
  assert.equal(getElementById('provider-cost-preview').textContent, '等待有效的费用地址');
  assert.equal(getElementById('provider-origin-warning').hidden, true);
});

test('面板禁用收尾中止并尊重未接受的中止回执', async () => {
  const cid = 'panel-finalizing';
  const job = { jobId: 'ending-job', conversationId: cid, model: 'step-5', status: 'running', phase: 'finalizing', durationMs: 500 };
  const state = { settings: {}, conversationId: cid, conversationActiveJobs: [job], activeJobs: [job] };
  let cancelCalls = 0;
  const { getElementById, poll } = createSidecarWindow(cid, async (path) => {
    if (path === '/api/cancel') {
      cancelCalls++;
      job.phase = 'finalizing';
      return Response.json({ cancelAccepted: false, status: 'running', phase: 'finalizing' });
    }
    if (path.startsWith('/api/job?')) return Response.json({ job });
    return Response.json(state);
  });
  const button = () => getElementById('btn-job-cancel');
  await until(() => button()?.disabled);
  button().click();
  assert.equal(cancelCalls, 0);
  job.phase = 'responding';
  poll();
  await until(() => button() && !button().disabled);
  button().click();
  await until(() => getElementById('toast-box')?.textContent.includes('任务正在收尾，无法中止'));
  assert.equal(cancelCalls, 1);
});

test('历史清空需要二次确认且不会首次点击直接删除', async () => {
  const cid = 'panel-clear';
  const row = { jobId: 'clear-job', conversationId: cid, status: 'completed', model: 'step-5', durationMs: 1000, promptPreview: 'clear' };
  const state = {
    settings: { uiTheme: 'light' }, models: [], conversationId: cid,
    conversationActiveJobs: [], conversationHistory: [row], activeJobs: [], history: [row],
    conversationGroups: [{ conversationId: cid, state: { conversationId: cid, title: 'Clear' },
      activeJobs: [], history: [row], historyCount: 1, updatedAt: Date.now() }],
  };
  let clears = 0;
  const { getElementById } = createSidecarWindow(cid, async (path, { method }) => {
    if (path === '/api/history/clear') { clears++; return Response.json({ ok: true }); }
    return Response.json(state);
  });
  const clickTab = (tab) => {
    const event = new Event('click');
    Object.defineProperty(event, 'target', { value: { closest: () => ({ getAttribute: () => tab }) } });
    getElementById('tab-nav').dispatchEvent(event);
  };
  await until(() => getElementById('mon-control-slot'));
  clickTab('history');
  await until(() => getElementById('btn-clear-hist'));
  const button = getElementById('btn-clear-hist');
  button.click();
  assert.equal(clears, 0);
  assert.equal(button.textContent, '确认清空全部？');
  assert.equal(getElementById('hist-clear-note').hidden, false);
  button.click();
  await until(() => clears === 1);
});

test('会话线程支持预览、Fork，关闭失败不会假报成功', async () => {
  const cid = 'panel-threads';
  const threads = [{ threadId: 'thread-one', conversationId: cid, title: 'Thread one', model: 'step-5', sandbox: 'read-only', updatedAt: new Date().toISOString(), cwd: 'C:/work' }];
  const state = { settings: { uiTheme: 'light' }, models: [], diagnostics: { connected: true }, conversationId: cid,
    conversationActiveJobs: [], conversationHistory: [], threads };
  let failClose = true;
  const { getElementById } = createSidecarWindow(cid, async (path, { method, body }) => {
    if (path === '/api/thread') {
      const payload = JSON.parse(body);
      if (payload.action === 'read') return Response.json({ threadId: payload.threadId, messages: [{ role: 'user', content: 'hello preview' }] });
      if (payload.action === 'fork') {
        state.threads.push({ ...threads[0], threadId: 'thread-fork', title: 'Thread fork' });
        return Response.json({ threadId: 'thread-fork', forkedFrom: payload.threadId });
      }
      if (payload.action === 'close' && failClose) return Response.json({ error: 'close failed' }, { status: 500 });
      return Response.json({ closed: true, threadId: payload.threadId });
    }
    return Response.json(state);
  });
  const clickTab = (tab) => {
    const event = new Event('click');
    Object.defineProperty(event, 'target', { value: { closest: () => ({ getAttribute: () => tab }) } });
    getElementById('tab-nav').dispatchEvent(event);
  };
  await until(() => getElementById('mon-control-slot'));
  clickTab('settings');
  await until(() => getElementById('thread-preview-0'));
  getElementById('thread-preview-0').click();
  await until(() => getElementById('tab-content')?.innerHTML.includes('hello preview'));
  getElementById('thread-fork-0').click();
  await until(() => (getElementById('toast-box')?.textContent || '').includes('已派生分支'));
  await until(() => getElementById('tab-content')?.innerHTML.includes('新分支'));
  failClose = true;
  getElementById('thread-close-0').click();
  await until(() => (getElementById('toast-box')?.textContent || '').includes('线程操作失败'));
  assert.doesNotMatch(getElementById('toast-box').textContent, /已从桥接列表移除/);
  failClose = false;
  getElementById('thread-close-0').click();
  await until(() => (getElementById('toast-box')?.textContent || '').includes('已从桥接列表移除'));
});

test('面板断连显示离线提示并在恢复后清除', async () => {
  const cid = 'panel-offline';
  const state = { settings: { uiTheme: 'light' }, models: [], diagnostics: { connected: true }, conversationId: cid,
    conversationActiveJobs: [], conversationHistory: [] };
  let offline = true;
  const { getElementById, poll } = createSidecarWindow(cid, async () => {
    if (offline) throw new Error('offline');
    return Response.json(state);
  });
  await until(() => getElementById('top-sub'));
  for (let i = 0; i < 4; i++) { poll(); await delay(20); }
  await until(() => (getElementById('top-sub')?.textContent || '').includes('连接已断开'));
  offline = false;
  poll();
  await until(() => (getElementById('top-sub')?.textContent || '').includes('RPC 已连接'));
  assert.ok(!getElementById('top-sub').classList.contains('is-offline'));
});

test('胶囊显示多任务计数与低余额分级预警', async () => {
  const { byId, context, load } = createCapsuleWindow();
  const overlay = load();
  const root = byId('agy-stepcode-bridge-capsule').shadowRoot.getElementById('root');
  const base = {
    ...overlay.getState(),
    settings: { uiTheme: 'light', defaultStepCodeEnabled: true },
    conversationStates: { current: { conversationId: 'current', enabled: true } },
    stepcodeAccess: { conversationId: 'current', enabled: true },
    activeJobs: [
      { jobId: 'a', conversationId: 'current', model: 'step-5', reasoningEffort: 'max', durationMs: 1000 },
      { jobId: 'b', conversationId: 'current', model: 'step-5', reasoningEffort: 'max', durationMs: 2000 },
    ],
    quota: { available: true, currency: 'CNY', remaining: 8, total: 100, primary: { remainingPercent: 8 } },
  };
  overlay.updateState(base);
  assert.match(root.innerHTML, /aria-label="另有 1 项运行中">\+1<\/span>/);
  assert.match(root.innerHTML, /pill-quota is-err[^>]*>余 8%<\/span>/);
  overlay.updateState({ ...base, activeJobs: [base.activeJobs[0]], quota: { ...base.quota, remaining: 20, primary: { remainingPercent: 20 } } });
  assert.match(root.innerHTML, /pill-quota is-warn[^>]*>余 20%<\/span>/);
  const balance = { available: true, provider: 'stepfun', checkedAt: Date.now() - 100, primary: { remainingPercent: 50 } };
  const current = { ...base, activeJobs: [], effectiveDefaults: { provider: 'stepfun' }, quota: balance, quotaConversationId: 'current' };
  overlay.updateState(current);
  const shadow = byId('agy-stepcode-bridge-capsule').shadowRoot;
  shadow.getElementById('cap-refresh').click();
  const failed = context.window.__AGYStepCodeBridgeConfig.rpcQueue.shift();
  overlay.deliverRpcResponses([{ id: failed.id, ok: false, status: 503, error: 'temporary failure' }]);
  await until(() => root.innerHTML.includes('余 50% · 过期'));
  overlay.updateState({ ...current, quota: { ...balance, checkedAt: Date.now() + 100, provider: 'other', primary: { remainingPercent: 12 } } });
  assert.doesNotMatch(root.innerHTML, /余 12%/);
  assert.match(root.innerHTML, /余 50% · 过期/);
  overlay.updateState({ ...current, quota: { ...balance, checkedAt: Date.now() + 200, primary: { remainingPercent: 47 } },
    recentFailures: [{ conversationId: 'current', status: 'interrupted', finishedAt: new Date().toISOString() }] });
  assert.match(root.innerHTML, /余 47%<\/span>/);
  assert.doesNotMatch(root.innerHTML, /额度数据已过期/);
  assert.match(root.innerHTML, /pill-wrap interrupted/);
  assert.match(shadow.getElementById('cap-btn').getAttribute('title'), /任务已中断/);
  overlay.dispose();
});

test('CDP 队列超时与过期响应双向丢弃', async (t) => {
  const { context, byId, load } = createCapsuleWindow();
  let expire;
  context.setTimeout = (fn, ms) => {
    if (ms === 12_000) { expire = fn; return 1; }
    return setTimeout(fn, ms);
  };
  context.clearTimeout = () => {};
  const overlay = load();
  const shadow = byId('agy-stepcode-bridge-capsule').shadowRoot;
  shadow.getElementById('cap-refresh').click();
  const cfg = context.window.__AGYStepCodeBridgeConfig;
  assert.equal(cfg.rpcQueue.length, 1);
  assert.equal(cfg.rpcPending.size, 1);
  expire();
  assert.equal(cfg.rpcQueue.length, 0);
  assert.equal(cfg.rpcPending.size, 0);

  const injector = new CdpCapsuleInjector({
    hub: { privacy: { text: (value) => value } },
    httpBridge: { dispatchApi: async () => { throw new Error('should not dispatch expired request'); } },
  });
  connectCapsuleWindow(injector, context);
  t.after(() => injector.dispose());
  const deliver = t.mock.method(overlay, 'deliverRpcResponses');
  cfg.rpcQueue.push({ id: 'expired', method: 'POST', path: '/api/refresh', body: { conversationId: 'current' }, expiresAt: Date.now() - 1 });
  await injector._drainRpcQueues();
  const reply = deliver.mock.calls[0].arguments[0][0];
  assert.equal(reply.ok, false);
  assert.equal(reply.status, 408);
});

test('CDP 胶囊跨对话实时计时，空闲时无 DOM 更新，停止任务或卸载后清除计时器', async (t) => {
  const { context, byId, tick, timers, stable, load } = createCapsuleWindow();
  let now = Date.now();
  context.Date = class extends Date { static now() { return now; } };
  context.location.pathname = '/c/conv-a';
  const settings = { enableWindowOverlay: true, capsuleDockMode: 'dual' };
  const startedAt = new Date(now - 3000).toISOString();
  const jobs = [
    { jobId: 'a', conversationId: 'conv-a', model: 'stepfun/step-5', reasoningEffort: 'max', createdAt: new Date(now - 12000).toISOString(),
      durationMs: 12000, prompt: 'private task details', speed: { liveTokPerSec: 58.4, avgTokPerSec: 52, peakTokPerSec: 61.2 } },
    { jobId: 'b', conversationId: 'conv-b', model: 'stepfun/step-5', reasoningEffort: 'low', startedAt, durationMs: 3000,
      speed: { liveTokPerSec: 6.5, avgTokPerSec: 0, peakTokPerSec: 6.5 } },
  ];
  const history = [{ conversationId: 'conv-c', status: 'completed', finishedAt: new Date(now - 500).toISOString(), responsePreview: 'private reply' }];
  const recentFailures = [{ conversationId: 'conv-c', status: 'interrupted', finishedAt: new Date(now - 750).toISOString(), error: 'bridge restarted' }];
  let activeJobs = jobs;
  const queries = [];
  const hub = {
    store: { getSettings: () => settings },
    setActiveConversation() {}, upsertConversationMeta() {},
    getConversationAccess: (conversationId) => ({ conversationId, enabled: true }),
    resolveEffectiveParams: () => ({}),
    getState: async (args) => {
      queries.push(args);
      return { settings, conversationStates: {}, configDefaults: {}, history, recentFailures, quota: null, activeJobs };
    },
  };
  const injector = new CdpCapsuleInjector({ hub });
  t.after(() => injector.dispose());
  t.mock.method(injector, '_discoverTargets', async () => [{ wsUrl: 'fixture', url: context.location.href }]);
  connectCapsuleWindow(injector, context);
  await injector.syncNow();
  assert.deepEqual(queries, [{ historyLimit: 40 }]);
  const host = () => byId('agy-stepcode-bridge-capsule');
  const shadow = (id) => host().shadowRoot.getElementById(id);
  const label = () => shadow('cap-label').textContent;
  const snapshot = context.window.__AGYStepCodeBridgeOverlay.getState();
  assert.ok(Number.isFinite(snapshot.snapshotAt));
  assert.deepEqual(Object.keys(snapshot.activeJobs[0]).sort(), ['autoSelected', 'avgTokPerSec', 'conversationId', 'durationMs', 'jobId', 'liveTokPerSec', 'model', 'reasoningEffort', 'selectionSource', 'startedAt']);
  assert.equal(snapshot.activeJobs[0].startedAt, jobs[0].createdAt);
  assert.equal(snapshot.activeJobs[1].conversationId, 'conv-b');
  assert.deepEqual(Object.keys(snapshot.history[0]).sort(), ['conversationId', 'finishedAt', 'status']);
  assert.equal(snapshot.history[0].conversationId, 'conv-c');
  assert.equal(snapshot.recentFailures[0].status, 'interrupted');
  assert.equal(snapshot.recentFailures[0].error, 'bridge restarted');
  assert.deepEqual([...timers.values()].sort(), [1500, 200]);
  assert.equal(label(), 'StepCode · step-5 · 12.0s · 58 tok/s');
  const refresh = shadow('cap-refresh');
  now += 200;
  tick(200);
  assert.equal(label(), 'StepCode · step-5 · 12.2s · 58 tok/s');
  assert.equal(shadow('cap-refresh'), refresh);
  context.location.pathname = '/c/conv-b';
  context.window.navigation.dispatchEvent(new Event('currententrychange'));
  assert.equal(label(), 'StepCode · step-5 · 3.2s · 6.5 tok/s');
  now += 400;
  tick(200);
  assert.equal(label(), 'StepCode · step-5 · 3.6s · 6.5 tok/s');
  context.location.pathname = '/c/conv-c';
  context.window.dispatchEvent(new Event('popstate'));
  assert.equal(label(), 'StepCode · step-5');
  stable(host().parentElement, [host()]);
  context.location.pathname = '/c/conv-a';
  context.window.dispatchEvent(new Event('hashchange'));
  assert.equal(label(), 'StepCode · step-5 · 12.6s · 58 tok/s');

  const capButton = shadow('cap-btn');
  jobs[0].speed.liveTokPerSec = 73.6;
  await injector.syncNow();
  assert.equal(shadow('cap-btn'), capButton);
  assert.match(label(), /12\.0s · 74 tok\/s/);

  delete jobs[1].durationMs;
  context.location.pathname = '/c/conv-b';
  await injector.syncNow();
  assert.equal(label(), 'StepCode · step-5 · 3.6s · 6.5 tok/s');
  now += 200;
  tick(200);
  assert.equal(label(), 'StepCode · step-5 · 3.8s · 6.5 tok/s');
  load();
  assert.equal(label(), 'StepCode · step-5 · 3.8s · 6.5 tok/s');
  assert.equal(timers.size, 2);
  activeJobs = [];
  await injector.syncNow();
  assert.equal(label(), 'StepCode · step-5');
  assert.deepEqual([...timers.values()], [1500]);
  stable(host().parentElement, [host()]);
  activeJobs = jobs;
  await injector.syncNow();
  assert.equal(timers.size, 2);
  context.window.__AGYStepCodeBridgeOverlay.dispose();
  assert.equal(timers.size, 0);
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
