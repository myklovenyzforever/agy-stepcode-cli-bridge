import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdirSync, readFileSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AGENT_AUTO, AUTO_MAX_REASONING_EFFORTS, DEFAULT_AUTO_MAX_REASONING_EFFORT, getBridgePaths, getConversationStoragePaths, retryTransient, STEP5_SWEET_SPOT_EFFORT } from '../lib/paths.mjs';
import { estimateOutputTokens, JobRunner, normalizeTokenUsage, OutputSpeedTracker } from '../lib/job-runner.mjs';
import { BridgeStore, normalizeSettings } from '../lib/store.mjs';
import { StepCodeClientPool } from '../lib/stepcode-client.mjs';
import { readLocalCatalog, updateProviderConfig, updateProviderConfigAsync } from '../lib/stepcode-config.mjs';
import { HttpBridgeServer } from '../lib/http-bridge.mjs';
import { createHub, json, write, temp, removeTemp } from './helpers/fixtures.mjs';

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
  const store = new BridgeStore(root);
  t.after(async () => { await store.flush(); removeTemp(root); });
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
  const store = new BridgeStore(root);
  t.after(async () => { await store.flush(); removeTemp(root); });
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
  const store = new BridgeStore(root);
  t.after(async () => { await store.flush(); removeTemp(root); });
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
  const store = new BridgeStore(root);
  t.after(async () => { await store.flush(); removeTemp(root); });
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

test('智能选模常量、设置归一化与对话独立智能状态', (t) => {
  assert.equal(AGENT_AUTO, '__agent_auto__');
  assert.deepEqual(AUTO_MAX_REASONING_EFFORTS, ['high', 'xhigh', 'max']);
  assert.equal(DEFAULT_AUTO_MAX_REASONING_EFFORT, 'max');
  assert.equal(STEP5_SWEET_SPOT_EFFORT, 'high');
  const settings = normalizeSettings({ defaultReasoningEffort: AGENT_AUTO, autoMaxReasoningEffort: 'xhigh' });
  assert.equal(settings.defaultReasoningEffort, AGENT_AUTO);
  assert.equal(settings.autoMaxReasoningEffort, 'xhigh');
  assert.equal(normalizeSettings({ autoMaxReasoningEffort: 'low' }).autoMaxReasoningEffort, 'max');
  const { hub } = createHub(t);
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
  const { hub } = createHub(t);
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
  const { hub } = createHub(t);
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
  const { hub } = createHub(t);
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
  const { hub } = createHub(t);
  hub.store.updateConversationState('flash-auto', { model: AGENT_AUTO, reasoningEffort: AGENT_AUTO, autoMaxReasoningEffort: 'max' });
  const resolved = hub.resolveEffectiveParams({
    conversationId: 'flash-auto', model: 'step/step-3.5-flash-2603', reasoningEffort: 'xhigh',
  });
  assert.equal(resolved.model, 'step/step-3.5-flash-2603');
  assert.equal(resolved.reasoningEffort, 'high');
  assert.deepEqual(resolved.autoSelected, { model: true, effort: true });
});

test('forceModel 显式覆盖固定项并绕过 Step 5 智能 off 纠正', (t) => {
  const { hub } = createHub(t);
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
  const { hub, home } = createHub(t);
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
  assert.equal(hub.syncSettingsToConfigToml(hub.resolveEffectiveParams({ conversationId: 'sync-auto' }), { syncToGlobal: true }).synced, true);
  const effortAuto = readFileSync(cfg, 'utf8');
  assert.match(effortAuto, /defaultProvider = "step"/);
  assert.match(effortAuto, /defaultModel = "step-3.5-flash-2603"/);
  assert.match(effortAuto, /defaultThinkingLevel = "low"/);
  assert.doesNotMatch(effortAuto, /__agent_auto__/);
});

test('智能模式连接测试使用真实兜底模型并展示智选文案', async (t) => {
  const { hub } = createHub(t);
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
  assert.match(result.message, /按需分配（兜底 step-5） \/ 按需调档（≤max）/);
});

test('任务实时摘要、归档与历史保留智选来源和封顶信息', (t) => {
  const { hub, work } = createHub(t);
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

test('配置写入失败整体回滚，TOML 多行值和子表原样保留', (t) => {
  const home = temp();
  t.after(() => removeTemp(home));
  const toml = join(home, 'config.toml'), models = join(home, 'models.json'), auth = join(home, 'auth.json');
  const banner = "banner = '''\n[example]\ndefaultModel = \"untouched\"\n'''\nitems = [\n  [1, 2],\n]\n";
  const table = '[extensions.example]\ndefaultProvider = "nested"\n';
  const initial = banner + "'defaultModel' = 'stepfun/step-5' # selected\n" + table;
  writeFileSync(toml, initial);
  write(models, { providers: {} });
  const input = { provider: 'custom', baseUrl: 'http://localhost/v1', apiKey: 'fixture-key', syncToGlobal: true };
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


test('GET /api/history paginates tied dates without duplicates and intersects filters within one conversation', async t => {
  const { hub, data, work } = createHub(t);
  const api = new HttpBridgeServer({ hub });
  await api.start();
  try {
    for (const cid of ['one', 'two']) {
      hub.store.saveStateNow(cid, { workspacePath: work });
      const rows = Array.from({ length: 7 }, (_, i) => ({ jobId: cid + i, conversationId: cid, modelFullId: i === 3 ? 'other/m' : 'p/m',
        model: 'm', status: i % 2 ? 'failed' : 'completed', finishedAt: '2026-01-0' + (1 + Math.floor(i / 2)) + 'T12:00:00Z',
        promptPreview: 'query', changedFiles: [{ path: 'result-' + i }], threadId: 'thread-' + i }));
      writeFileSync(getConversationStoragePaths(data, cid).historyFile, rows.map(r => JSON.stringify(r)).join('\n'));
    }
    const history = async (params, expected = 200) => {
      const res = await fetch(api.baseUrl + '/api/history?' + new URLSearchParams({ conversationId: 'one', ...params }),
        { headers: { 'X-Bridge-Token': api.token } });
      assert.equal(res.status, expected);
      return res.json();
    };
    const ids = [];
    let page = await history({ limit: 2 });
    assert.equal(page.totalCount, 7);
    while (true) {
      ids.push(...page.items.map(row => row.jobId));
      assert.deepEqual(page.groups.map(g => g.conversationId), ['one']);
      if (!page.hasMore) break;
      assert.ok(page.nextCursor);
      page = await history({ limit: 2, cursor: page.nextCursor });
    }
    assert.equal(page.nextCursor, null);
    assert.deepEqual(ids, ['one6', 'one4', 'one5', 'one2', 'one3', 'one0', 'one1']);
    const filtered = await history({ status: 'failed', since: '2026-01-02', until: '2026-01-03', model: 'other/m', search: 'RESULT-3' });
    assert.deepEqual(filtered.items.map(row => row.jobId), ['one3']);
    assert.equal((await history({ search: 'thread-4' })).totalCount, 1);
    assert.equal((await history({ cursor: 'invalid' }, 400)).errorCode, 'INVALID_CURSOR');
    assert.equal((await history({ since: 'invalid' }, 400)).errorCode, 'INVALID_HISTORY_FILTER');
    assert.equal((await history({ conversationId: '', windowId: 'blank' })).totalCount, 0);
  } finally { await api.stop(); }
});

test('GET /api/history groups all conversations, marks and orders the current group, and keeps scoped pages isolated', async t => {
  const { hub, data, work } = createHub(t);
  const api = new HttpBridgeServer({ hub });
  await api.start();
  try {
    for (const [cid, title, workspaceName] of [['one', '当前对话', 'workspace-one'], ['two', '历史对话', 'workspace-two']]) {
      hub.store.saveStateNow(cid, { title, workspaceName, workspacePath: join(work, workspaceName) });
      const rows = Array.from({ length: cid === 'one' ? 2 : 3 }, (_, i) => ({ jobId: cid + i, conversationId: cid,
        conversationTitle: title, cwd: join(work, workspaceName), model: 'm', status: 'completed',
        finishedAt: cid === 'one' ? '2026-01-01T12:00:00Z' : '2026-01-02T12:00:00Z', promptPreview: title + ' ' + i }));
      writeFileSync(getConversationStoragePaths(data, cid).historyFile, rows.map(row => JSON.stringify(row)).join('\n'));
    }
    const request = async (path, params) => {
      const res = await fetch(api.baseUrl + path + '?' + new URLSearchParams(params), { headers: { 'X-Bridge-Token': api.token } });
      assert.equal(res.status, 200);
      return res.json();
    };
    for (const flag of [{ historyScope: 'all' }, { allConversations: '1' }]) {
      const page = await request('/api/history', { ...flag, conversationId: 'one', limit: 10 });
      assert.equal(page.totalCount, 5);
      assert.deepEqual(page.groups.map(group => group.conversationId), ['one', 'two']);
      assert.deepEqual(page.groups.map(group => group.isCurrent), [true, false]);
      assert.deepEqual(page.groups.map(group => group.count), [2, 3]);
      assert.deepEqual(page.groups.map(group => group.conversationTitle), ['当前对话', '历史对话']);
      assert.deepEqual(page.groups.map(group => group.workspaceName), ['workspace-one', 'workspace-two']);
      assert.equal(page.groups[0].latestAt, '2026-01-01T12:00:00.000Z');
      assert.equal(page.groups[1].latestAt, '2026-01-02T12:00:00.000Z');
      assert.ok(page.groups.every(group => group.items.length === group.count));
    }
    const state = await request('/api/state', { view: 'history', historyScope: 'all', conversationId: 'one', historyLimit: 10 });
    assert.deepEqual(state.conversationGroups.map(group => group.conversationId), ['one', 'two']);
    assert.equal(state.history.length, 5);
    const scoped = await request('/api/history', { conversationId: 'one', limit: 1 });
    assert.equal(scoped.totalCount, 2);
    assert.ok(scoped.items.every(row => row.conversationId === 'one'));
    assert.deepEqual(scoped.groups.map(group => group.conversationId), ['one']);
  } finally { await api.stop(); }
});

test('Hub preview returns only the last five messages, retaining their Markdown and roles', async t => {
  const { hub, work, home } = createHub(t);
  const sessionFile = join(home, 'preview.jsonl'), threadId = 'thread', cid = 'preview-chat';
  const messages = Array.from({ length: 8 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user',
    content: [{ type: 'text', text: [String(i), '```js', '  x()', '```', '', '末行'].join('\n') }] }));
  write(sessionFile, { id: threadId, file: sessionFile, messages });
  hub.setConversationAccess({ conversationId: cid, enabled: true });
  hub.store.saveThreadMeta(threadId, { cwd: work, sessionFile, conversationId: cid });
  const result = await hub.manageThread({ conversationId: cid, threadId, action: 'preview' });
  assert.equal(result.totalMessages, messages.length);
  assert.deepEqual(result.messages, messages.slice(-5));
});

test('stream archives reconstruct long text, lazy step bodies and patches outside bounded live buffers', async t => {
  const { hub, work } = createHub(t);
  const store = hub.store, id = 'stream', text = '流🙂'.repeat(15000);
  store.createJob({ jobId: id, cwd: work, prompt: 'stream', conversationId: 'logs' });
  store.beginMessage(id);
  for (const field of ['liveText', 'reasoningBuffer']) store.appendLiveDelta(id, field, text);
  for (let i = 0; i < 170; i++) store.appendStep(id, 'tool', 'part ' + i, 'detail-' + i);
  const patch = { path: 'file', patch: '+changed\n' };
  store.appendFilePatch(id, patch);
  const live = store.getActiveJob(id);
  assert.ok(live.liveText.length <= 16384 && live.reasoningBuffer.length <= 16384 && live.steps.length <= 160);
  assert.ok(['.log.jsonl', '.patches.jsonl'].every(s => statSync(join(store.paths.jobsDir, id + s)).size > 0));
  store.finishJob(id, { status: 'completed' });
  const summary = store.getJob(id, { includeSteps: 'summary' });
  assert.equal(summary.outputLength, text.length);
  assert.ok(summary.responseText.length <= 500);
  assert.equal(summary.steps.length, 170);
  assert.ok(summary.steps.every(s => s.hasDetail && !('detail' in s)));
  assert.equal(store.getJob(id, { stepIndex: 0 }).step.detail, 'detail-0');
  assert.equal(store.getJob(id, { includeFullOutput: true }).responseText, text);
  assert.deepEqual(store.getJob(id, { includeDiff: true }).fileDiffs, [patch]);
  assert.deepEqual(store.getJob(id, { sinceRevision: summary.revision }), { unchanged: true, revision: summary.revision });
  const recent = store.listRecentFinished()[0];
  for (const field of ['responseText', 'liveText', 'steps', 'fileDiffs', 'diffText', 'prompt']) assert.ok(!(field in recent));
});

test('per-job and shared archive byte budgets survive a reboot and bound escaped Unicode', async t => {
  const budgets = { maxJobLogBytes: 400, maxJobPatchBytes: 380, maxTotalLogBytes: 630, maxTotalPatchBytes: 570 };
  const { hub, data, work } = createHub(t, budgets);
  let store = hub.store;
  const used = { log: 0, patches: 0 };
  for (const id of ['first', 'second', 'third']) {
    store.createJob({ jobId: id, prompt: 'budget', cwd: work });
    const big = '中"\\🙂'.repeat(800);
    store.appendLiveDelta(id, 'liveText', big);
    store.appendFilePatch(id, { path: 'patch', patch: big });
    store.finishJob(id, { status: 'completed' });
    const record = store.getJob(id, {});
    assert.ok(record.logTruncated && record.patchesTruncated && !record.hasFullOutput && !record.hasFullDiff);
    for (const [kind, perJob, all] of [['log', 400, 630], ['patches', 380, 570]]) {
      const file = join(store.paths.jobsDir, id + '.' + kind + '.jsonl');
      const size = statSync(file, { throwIfNoEntry: false })?.size || 0;
      if (size) for (const row of readFileSync(file, 'utf8').trim().split('\n')) assert.equal(JSON.parse(row).truncated, true);
      assert.ok(size <= perJob);
      used[kind] += size;
      assert.ok(used[kind] <= all);
      if (id !== 'third') assert.ok(size > 0);
    }
    if (id === 'first') { await store.flush(); store = new BridgeStore(data, value => structuredClone(value), budgets); }
  }
  assert.ok(used.log > 400 && used.patches > 380);
  await store.flush();
});

test('worker cap, cancellable FIFO admission, three-idle retention and twenty-minute eviction', async t => {
  const { hub, work } = createHub(t, { maxWorkers: 2 });
  const pool = hub.pool, first = await pool.acquire(work), second = await pool.acquire(work);
  const order = [], controller = new AbortController();
  const queue = (id, signal) => pool.acquire(work, 'read-only', () => order.push(id), { signal });
  const a = queue('a'), b = queue('cancelled', controller.signal), c = queue('c');
  assert.equal(pool.diagnostics.queuedWorkers, 3);
  controller.abort();
  await assert.rejects(b, { name: 'AbortError' });
  pool.release(first);
  assert.equal(await a, first);
  assert.deepEqual(order, ['a']);
  assert.equal(pool.diagnostics.busyWorkers, 2);
  pool.release(second);
  assert.equal(await c, second);
  assert.deepEqual(order, ['a', 'c']);
  pool.release(first); pool.release(second);
  const larger = new StepCodeClientPool({ env: hub.env, maxWorkers: 4 });
  try {
    const workers = await Promise.all(Array.from({ length: 4 }, () => larger.acquire(work)));
    workers.forEach(w => larger.release(w));
    assert.equal(larger.diagnostics.workerCount, 3);
    for (const w of larger.workers) w.lastUsed -= 20 * 60_000;
    larger.evict();
    assert.equal(larger.diagnostics.workerCount, 0);
  } finally { await larger.close(); }
});

test('transient Windows write errors retry through the HTTP mutation and checkpoint failures reach persistenceHealth', async t => {
  const { hub, work } = createHub(t);
  const http = new HttpBridgeServer({ hub }), store = hub.store;
  const persist = store.saveStateNow.bind(store);
  const codes = ['EBUSY', 'EPERM', 'EACCES'];
  let attempts = 0;
  t.mock.method(store, 'saveStateNow', (...args) => {
    if (attempts < codes.length) throw Object.assign(new Error('fixture file lock'), { code: codes[attempts++] });
    return persist(...args);
  });
  assert.equal((await http.dispatchApi('POST', '/api/access', {}, { conversationId: 'locks', enabled: true })).stepcodeAccess.enabled, true);
  assert.equal(attempts, codes.length);
  let permanent = 0;
  await assert.rejects(retryTransient(() => { permanent++; throw Object.assign(new Error('volume full'), { code: 'ENOSPC' }); }), { code: 'ENOSPC' });
  assert.equal(permanent, 1);
  store.createJob({ jobId: 'checkpoint', cwd: work, prompt: 'checkpoint' });
  const checkpoint = join(store.paths.jobsDir, 'checkpoint.json.checkpoint');
  mkdirSync(checkpoint);
  store.updateActiveJob('checkpoint', { phase: 'thinking' });
  await store.flush();
  const state = await hub.getState({ view: 'settings', conversationId: 'locks' });
  assert.ok(state.diagnostics.persistenceHealth.writeFailureCount > 0);
  assert.ok(state.diagnostics.persistenceHealth.lastErrorCode && state.diagnostics.persistenceHealth.lastError);
  rmdirSync(checkpoint);
});

test('v1 truncated index recovery, orphan recovery and strictly increasing versions on reboot', async t => {
  const data = temp();
  t.after(() => removeTemp(data));
  const files = getBridgePaths(data);
  mkdirSync(files.jobsDir);
  const entry = { conversationId: 'old', cwd: data, status: 'completed', finishedAt: '2024-01-02', prompt: '旧任务', sandbox: 'workspace-write' };
  for (const id of ['indexed', 'lost']) write(join(files.jobsDir, id + '.json'), { ...entry, jobId: id });
  writeFileSync(files.historyIndexFile, JSON.stringify({ ...entry, jobId: 'indexed' }) + '\n{"torn":');
  write(join(files.jobsDir, 'orphan.json'), { ...entry, jobId: 'orphan', threadId: 'resumable', status: 'running', finishedAt: null });
  const old = new BridgeStore(data);
  assert.deepEqual(old.queryHistory({ conversationId: 'old' }).items.map(r => r.jobId).sort(), ['indexed', 'lost', 'orphan']);
  const record = old.getJob('orphan');
  assert.deepEqual([record.status, record.diffAttribution, record.recovery.threadId], ['unknown_outcome', 'unattributable', 'resumable']);
  const version = old.changed();
  const reboot = new BridgeStore(data);
  assert.ok(reboot.stateVersion > version);
  assert.equal(reboot.queryHistory({ conversationId: 'old' }).totalCount, 3);
});

for (const update of [updateProviderConfig, updateProviderConfigAsync]) {
  test(update.name + ' checks all file versions and preserves concurrent edits on rollback', async t => {
    const { home, hub } = createHub(t);
    const files = ['models.json', 'auth.json', 'config.toml'].map(n => join(home, n));
    const before = files.map(f => existsSync(f) ? readFileSync(f, 'utf8') : null);
    const marker = join(home, '.bridge-config-transaction.json');
    const input = { provider: 'test', modelId: 'm', apiKey: 'fixture-provider-value', baseUrl: 'http://localhost/v1', syncToGlobal: true };
    const invoke = onCommit => Promise.resolve().then(() => update(input, { home, onCommit }));
    await assert.rejects(invoke(() => {
      const transaction = json(marker);
      assert.equal(transaction.version, 1); assert.ok(transaction.transactionId);
      assert.deepEqual(transaction.files.map(r => r.file), ['models.json', 'auth.json', 'config.toml']);
      assert.ok(transaction.files.every(r => /^[a-f0-9]{64}$/.test(r.after)));
      throw new Error('commit fault');
    }), /commit fault/);
    assert.deepEqual(files.map(f => existsSync(f) ? readFileSync(f, 'utf8') : null), before);
    assert.ok(!existsSync(marker));
    await assert.rejects(invoke(() => {
      writeFileSync(files[2], 'title = "external edit"\n');
      throw new Error('commit fault');
    }), { errorCode: 'CONFIG_ROLLBACK_FAILED' });
    assert.equal(readFileSync(files[2], 'utf8'), 'title = "external edit"\n');
    const restarted = readLocalCatalog({ home, env: hub.env });
    assert.equal(restarted.incompleteTransaction.errorCode, 'CONFIG_TRANSACTION_INCOMPLETE');
    assert.equal(restarted.incompleteTransaction.transactionId, json(marker).transactionId);
    await assert.rejects(invoke(), { errorCode: 'CONFIG_TRANSACTION_INCOMPLETE' });
    assert.equal((await hub.getModelsAndQuota({ compact: false })).diagnostics.configTransaction.errorCode, 'CONFIG_TRANSACTION_INCOMPLETE');
  });
}

test('final responseText is preserved intact even when intermediate logs exhaust the per-job log budget', async t => {
  const { data } = createHub(t);
  const store = new BridgeStore(data, undefined, { maxJobLogBytes: 1024, maxTotalLogBytes: 4096 });
  store.createJob({ jobId: 'full-reply-job', conversationId: 'chat-a', prompt: 'long audit' });
  for (let i = 0; i < 20; i++) store.appendStep('full-reply-job', 'tool', 'step ' + i, 'x'.repeat(120));
  const finalReport = '完整最终审查报告：' + '段落结论。'.repeat(260) + '【结尾标记】';
  store.finishJob('full-reply-job', { status: 'completed', responseText: finalReport });
  const reloaded = new BridgeStore(data, undefined, { maxJobLogBytes: 1024, maxTotalLogBytes: 4096 });
  const detail = reloaded.getJob('full-reply-job', { includeFullOutput: true });
  assert.equal(detail.logTruncated, true);
  assert.equal(detail.hasFullOutput, true);
  assert.equal(detail.responseText, finalReport);
  assert.ok(detail.responseText.endsWith('【结尾标记】'));
});

