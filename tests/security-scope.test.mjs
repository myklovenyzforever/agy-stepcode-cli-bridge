import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getConversationStoragePaths, SANDBOX_MODES } from '../lib/paths.mjs';
import { normalizeBaseUrl, readLocalCatalog, updateProviderConfig } from '../lib/stepcode-config.mjs';
import { fetchStepCodeQuota } from '../lib/stepcode-quota.mjs';
import { createHub, temp, removeTemp, json, write, listen, until } from './helpers/fixtures.mjs';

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


test('legacy sandbox migration, one-run consent and the two worker tool tiers', async t => {
  const { hub, home, work } = createHub(t, {}, ({ data }) => write(join(data, 'settings.json'), { sandbox: 'workspace-write' }));
  assert.deepEqual(SANDBOX_MODES, ['read-only', 'full-access']);
  const params = { conversationId: 'legacy', cwd: work };
  hub.setConversationAccess({ ...params, enabled: true });
  const run = extra => hub.startAndWaitJob({ ...params, prompt: 'inspect', waitSec: 3, ...extra });
  const effective = extra => hub.resolveEffectiveParams({ ...params, ...extra });
  assert.equal(effective().legacySandboxNeedsConfirm, true);
  for (const mode of ['ask', 'review']) assert.equal(effective({ mode, sandbox: 'full-access', forceModel: true }).sandbox, 'read-only');
  await assert.rejects(run({ forceModel: true }), { errorCode: 'SANDBOX_CONFIRMATION_REQUIRED' });
  const once = await run({ mode: 'code', confirmFullAccess: true });
  assert.deepEqual([once.status, once.sandbox], ['completed', 'full-access']);
  assert.equal(effective().legacySandboxNeedsConfirm, true);
  hub.updateConversationState('legacy', { sandbox: 'read-only' });
  for (const uiLockOverride of [true, false]) {
    hub.updateConversationState('legacy', { uiLockOverride });
    for (const forceModel of [true, false]) await assert.rejects(run({ sandbox: 'full-access', confirmFullAccess: true, forceModel }),
      { errorCode: 'SANDBOX_PERMISSION_DENIED' });
  }
  assert.equal((await run({ mode: 'review' })).status, 'completed');
  const launches = readFileSync(join(home, 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).filter(e => e.op === 'launch');
  assert.ok(launches.some(e => e.flags.includes('--approve') && e.preset === 'full-access' && e.nonInteractive === 'allow'));
  assert.ok(launches.some(e => e.flags[e.flags.indexOf('--tools') + 1] === 'read,grep,find,ls' && !e.flags.includes('--approve') && e.nonInteractive === 'deny'));
  hub.updateConversationState('legacy', { sandbox: 'full-access' });
  assert.deepEqual([effective().sandbox, effective().legacySandboxNeedsConfirm], ['full-access', false]);
  assert.throws(() => hub.updateConversationState('legacy', { sandbox: 'workspace-write' }), { errorCode: 'INVALID_SANDBOX' });
});

test('independent blank windows, observe-only reads, cancel and TTL', async t => {
  const { hub } = createHub(t, { pendingTtlMs: 60000 });
  const a = { windowId: 'left', draftId: 'draft', conversationId: null };
  const b = { ...a, windowId: 'right' };
  const arm = scope => hub.setConversationAccess({ ...scope, pendingNewConversation: true, enabled: true });
  const left = arm(a), right = arm(b);
  assert.notEqual(left.pendingToken, right.pendingToken);
  assert.equal(arm(a).pendingToken, left.pendingToken);
  const incoming = { ...a, conversationId: 'new-left', pendingToken: left.pendingToken, claimPending: true };
  for (const read of [() => hub.getState({ ...incoming, view: 'workbench' }), () => hub.getModelsAndQuota(incoming)]) {
    assert.equal((await read()).stepcodeAccess.enabled, false);
    assert.equal(hub.store.hasRecordedConversation('new-left'), false);
    assert.equal(hub.pendingRecord(a).token, left.pendingToken);
  }
  await assert.rejects(hub.registerWindow({ ...incoming, windowId: b.windowId }), { errorCode: 'PENDING_SCOPE_MISMATCH' });
  assert.equal(hub.setConversationAccess({ ...b, cancelPending: true }).cancelled, true);
  assert.equal(hub.pendingRecord(b), null);
  const expired = arm(b);
  const realNow = Date.now();
  const clock = t.mock.method(Date, 'now', () => expired.pendingRecord.expiresAt + 1);
  assert.equal(hub.pendingRecord(b), null);
  clock.mock.restore();
  assert.ok(expired.pendingRecord.expiresAt > realNow);
  await assert.rejects(hub.registerWindow({ ...b, conversationId: 'new-right', pendingToken: expired.pendingToken, claimPending: true }),
    { errorCode: 'PENDING_SCOPE_MISMATCH' });
});

test('first registration publishes to disk before consumption, rejects concurrent claims and retries failed writes', async t => {
  const { hub, data } = createHub(t);
  const scope = { windowId: 'window', draftId: 'draft' };
  const { pendingToken } = hub.setConversationAccess({ ...scope, enabled: true });
  const claim = { ...scope, pendingToken, conversationId: 'new', claimPending: true };
  const persist = hub.store.saveStateNow.bind(hub.store);
  const stateFile = getConversationStoragePaths(data, 'new').stateFile;
  let finish;
  const hook = t.mock.method(hub.store, 'saveStateNow', (...args) => new Promise((resolve, reject) => {
    finish = ok => {
      if (!ok) return reject(Object.assign(new Error('fixture disk full'), { code: 'ENOSPC' }));
      const result = persist(...args);
      assert.equal(json(stateFile).enabled, true);
      assert.equal(hub.pendingRecord(scope).token, pendingToken);
      resolve(result);
    };
  }));
  const first = hub.registerWindow(claim);
  assert.equal(hub.pendingRecord(scope).token, pendingToken);
  await assert.rejects(hub.registerWindow(claim), { errorCode: 'PENDING_CLAIM_IN_PROGRESS' });
  finish(false);
  await assert.rejects(first, { code: 'ENOSPC' });
  assert.equal(existsSync(stateFile), false);
  const retry = hub.registerWindow(claim);
  finish(true);
  assert.equal((await retry).claimed, true);
  assert.equal(hub.pendingRecord(scope), null);
  assert.equal(hub.getConversationAccess('new').enabled, true);
  hook.mock.restore();
});

test('a persisted chat beyond the 300-entry live cache cannot claim a draft', async t => {
  const { hub } = createHub(t);
  for (let i = 0; i <= 300; i++) hub.store.saveStateNow('chat-' + i, { enabled: false });
  assert.equal(Object.hasOwn(hub.store.getAllConversationStates(), 'chat-0'), false);
  const scope = { windowId: 'right', draftId: 'fresh' };
  const armed = hub.setConversationAccess({ ...scope, enabled: true });
  await assert.rejects(hub.registerWindow({ ...scope, claimPending: true, conversationId: 'chat-0' }), { errorCode: 'CONVERSATION_ALREADY_EXISTS' });
  assert.equal(hub.pendingRecord(scope).token, armed.pendingToken);
  assert.equal(hub.getConversationAccess('chat-0').enabled, false);
  // An independently published record may never have entered this Hub's index.
  const diskOnly = getConversationStoragePaths(hub.store.paths.dataDir, 'disk-only');
  mkdirSync(diskOnly.dir);
  write(diskOnly.stateFile, { conversationId: 'disk-only', enabled: false });
  await assert.rejects(hub.registerWindow({ ...scope, claimPending: true, conversationId: 'disk-only' }), { errorCode: 'CONVERSATION_ALREADY_EXISTS' });
  assert.equal(hub.pendingRecord(scope).token, armed.pendingToken);
});

test('dispatch resolves explicit CID, registered window, then a unique workspace', t => {
  const { hub, work, root } = createHub(t);
  const other = join(root, 'other');
  mkdirSync(other);
  for (const [cid, cwd] of [['a', work], ['b', other]]) {
    hub.setConversationAccess({ conversationId: cid, workspacePath: cwd, enabled: true, windowId: cid + '-window' });
  }
  const resolve = args => hub.requireAccess(args).conversationId;
  assert.equal(resolve({ conversationId: 'a', windowId: 'b-window', cwd: other }), 'a');
  assert.equal(resolve({ windowId: 'a-window', cwd: other }), 'a');
  assert.equal(resolve({ cwd: other }), 'b');
  assert.throws(() => resolve({ cwd: join(root, 'unrelated') }), { errorCode: 'CONVERSATION_REQUIRED' });
  hub.registerWindow({ windowId: 'blank', conversationId: null });
  assert.throws(() => resolve({ windowId: 'blank', cwd: other }), { errorCode: 'CONVERSATION_REQUIRED' });
  hub.registerWindow({ windowId: 'third', conversationId: 'c', workspacePath: work });
  assert.throws(() => resolve({ cwd: work }), { errorCode: 'CONVERSATION_REQUIRED' });
  assert.throws(() => resolve({}), { errorCode: 'CONVERSATION_REQUIRED' });
});

test('provider and origin binding, cost consent, distinct keys, multi-pool zero and unavailable quota', async t => {
  const { home, env } = createHub(t);
  const calls = [];
  let status = 200;
  const cost = await listen((req, res) => {
    calls.push(req.headers.authorization);
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ code: 200, data: { budget_pool_usages: [
      { pool_name: 'project', total: '10', used: 10, cost_currency: 'CNY' },
      { pool_name: 'personal-test', total: 20, used: 5 },
    ] } }));
  });
  t.after(cost.close);
  const globalKey = randomUUID(), modelKey = randomUUID(), costKey = randomUUID();
  const catalog = () => readLocalCatalog({ home, env: { ...env, STEP_API_KEY: globalKey } });
  const account = () => catalog().credentials('custom', 'tiny');
  assert.equal(catalog().credentials('stepfun', 'step-5').apiKey, globalKey);
  const input = { provider: 'custom', modelId: 'tiny', baseUrl: 'http://127.0.0.1:1/v1' };
  const save = patch => updateProviderConfig({ ...input, ...patch }, { home });
  save({});
  assert.equal(account().apiKey, '');
  const cache = {};
  const quota = (forceRefresh = true) => fetchStepCodeQuota({ local: account(), cache, forceRefresh });
  const missing = async reason => {
    const q = await quota();
    assert.deepEqual([q.quotaStatus, q.available, q.balance], [reason, false, null]);
  };
  await missing('no_cost_endpoint');
  save({ costApiUrl: input.baseUrl + '/cost' });
  await missing('unbound_key');
  save({ apiKey: modelKey, costApiUrl: cost.url + '/cost', costApiKey: costKey });
  assert.equal(catalog().credentials('step', 'small').apiKey, '');
  assert.equal(account().apiKey, modelKey);
  assert.throws(() => save({ baseUrl: cost.url + '/v1' }), { errorCode: 'CREDENTIAL_REBIND_REQUIRED' });
  await missing('cross_origin_blocked');
  assert.equal(calls.length, 0);
  save({ allowCrossOriginCostAuth: true });
  const result = await quota();
  assert.deepEqual([result.quotaStatus, result.available, result.balance], ['ok', true, 0]);
  assert.deepEqual(result.pools.map(q => [q.poolName, q.remaining]), [['project', 0], ['personal-test', 15]]);
  assert.equal((await quota(false)).checkedAt, result.checkedAt);
  assert.deepEqual(calls, ['Bearer ' + costKey]);
  assert.ok(![modelKey, costKey, globalKey].some(k => JSON.stringify([result, account().providerConfig]).includes(k)));
  status = 503;
  await missing('error');
  status = 404;
  await missing('no_cost_endpoint');
  const publicOrigin = 'http://localhost:1';
  save({ baseUrl: publicOrigin, apiKey: randomUUID() });
  assert.equal(account().providerConfig.credentialOrigin, publicOrigin);
});

test('scope-specific capsule visibility replays the Hub undo receipt including docking mode', async t => {
  const { hub } = createHub(t);
  const draft = { windowId: 'one', draftId: 'scratch' }, cid = 'known';
  const visible = p => hub.setCapsuleVisibility(p);
  await assert.rejects(visible({ conversationId: null, visible: false }), { errorCode: 'VISIBILITY_SCOPE_REQUIRED' });
  for (const target of [{ scope: 'conversation', conversationId: cid }, { scope: 'draft', ...draft }, { scope: 'all' }]) {
    const hide = await visible({ ...target, visible: false });
    assert.equal(hide.appliedScope, target.scope);
    assert.equal(hide.previousVisible, true);
    if (target.scope === 'draft') {
      assert.equal(hub.getCapsuleSnapshot(draft).draftCapsuleHidden, true);
      assert.equal(hub.getCapsuleSnapshot({ ...draft, windowId: 'two' }).draftCapsuleHidden, false);
    }
    assert.equal(hub.store.getSettings().enableWindowOverlay, target.scope !== 'all');
    const repeated = await visible({ ...target, visible: false });
    assert.equal((await visible(repeated.undoPayload)).visible, false);
    assert.equal((await visible(hide.undoPayload)).visible, true);
    assert.deepEqual(hide.undoPayload, { ...target, visible: true, ...(target.scope === 'all' ? { capsuleDockMode: 'dual' } : {}) });
  }
});


test('provider edits respect a credential binding stored in auth.json until explicitly rebound', t => {
  const { home, env } = createHub(t);
  const key = randomUUID(), provider = 'studio', allowed = 'http://localhost:39000', changed = 'http://localhost:39001';
  const configFile = join(home, 'models.json'), authFile = join(home, 'auth.json');
  write(authFile, { studio: { key, credentialBinding: { provider, allowedOrigins: [allowed] } } });
  const config = { providers: { studio: { baseUrl: changed, models: ['small'] } } };
  write(configFile, config);
  const account = () => readLocalCatalog({ home, env }).credentials(provider, 'small');
  assert.equal(account().providerConfig.hasApiKey, false);
  const edit = { provider, modelId: 'small', alias: 'Lab' };
  assert.throws(() => updateProviderConfig(edit, { home }), { errorCode: 'CREDENTIAL_REBIND_REQUIRED' });
  assert.deepEqual(json(configFile), config);
  updateProviderConfig({ ...edit, allowedOrigins: [changed] }, { home });
  assert.equal(account().providerConfig.credentialOrigin, changed);
  assert.equal(account().apiKey, key);
});

test('connection checks use provider-specific model and cost auth, handle 404 fallback and redact responses', async t => {
  const modelKey = randomUUID(), costKey = randomUUID(), seen = [];
  let modelsStatus = 200, costStatus = 200;
  const server = await listen((req, res) => {
    const models = req.url === '/v1/models';
    seen.push([req.url, req.headers.authorization]);
    res.writeHead(models ? modelsStatus : costStatus, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(models ? { data: [{ id: 'tiny' }] } : { code: 200, data: { usage_summary: { unlimited: true } } }));
  });
  t.after(server.close);
  const { hub } = createHub(t, {}, f => updateProviderConfig({ provider: 'lab', modelId: 'tiny', baseUrl: server.url + '/v1',
    costApiUrl: server.url + '/usage', apiKey: modelKey, costApiKey: costKey }, { home: f.home }));
  hub.updateConversationState('local', { model: 'lab/tiny' });
  const probe = () => hub.testConnection({ conversationId: 'local' });
  const connected = await probe();
  assert.deepEqual([connected.ok, connected.provider, connected.modelListed, connected.quota.unlimited], [true, 'lab', true, true]);
  assert.ok(seen.some(([path, auth]) => path === '/v1/models' && auth === 'Bearer ' + modelKey));
  assert.ok(seen.some(([path, auth]) => path === '/usage' && auth === 'Bearer ' + costKey));
  assert.ok(![modelKey, costKey].some(k => JSON.stringify(connected).includes(k)));
  modelsStatus = 404;
  assert.equal((await probe()).modelListed, null);
  costStatus = 403;
  const denied = await probe();
  assert.equal(denied.ok, false);
  assert.match(denied.error, /HTTP 404.*HTTP 403/);
  modelsStatus = 401;
  assert.match((await probe()).error, /HTTP 401/);
});

test('turning off access cancels an active job and gates every job, thread and file operation', async t => {
  const { hub, work } = createHub(t);
  const own = { conversationId: 'owner', cwd: work }, other = { ...own, conversationId: 'other' };
  for (const scope of [own, other]) hub.setConversationAccess({ ...scope, enabled: true });
  const { jobId } = await hub.startAndWaitJob({ ...own, prompt: '[hold]', waitSec: 0 });
  await until(() => hub.runner.jobs.get(jobId)?.accepted, 'accepted job');
  await assert.rejects(hub.waitJob(jobId, { ...other, steer: 'wrong chat' }), { errorCode: 'CONVERSATION_MISMATCH' });
  const done = hub.runner.jobs.get(jobId).done;
  hub.setConversationAccess({ ...own, enabled: false });
  await done;
  assert.equal(hub.store.getJob(jobId).status, 'cancelled');
  for (const call of [() => hub.waitJob(jobId, own), () => hub.manageThread({ ...own, action: 'list' }),
    () => hub.readSlice({ ...own, path: 'fixture.txt' }), () => hub.startAndWaitJob({ ...own, prompt: 'disabled' })]) {
    await assert.rejects(call(), { errorCode: 'STEPCODE_DISABLED' });
  }
});

test('a custom worker receives only its bound account and credential files stay out of replies, archives and attachments', async t => {
  const sentinel = randomUUID();
  const { hub, work, home } = createHub(t, {}, f => {
    f.env.STEP_API_KEY = randomUUID();
    f.env.STEP_TEST_PRIVATE = sentinel;
    updateProviderConfig({ provider: 'lab', modelId: 'tiny', baseUrl: 'http://127.0.0.1:1/v1', apiKey: sentinel }, { home: f.home });
  });
  const scope = { conversationId: 'account', cwd: work };
  hub.setConversationAccess({ ...scope, workspacePath: work, enabled: true });
  hub.updateConversationState('account', { model: 'lab/tiny' });
  const run = params => hub.startAndWaitJob({ ...scope, waitSec: 4, includeFullOutput: true, ...params });
  for (const name of ['models.json', 'auth.json']) {
    const path = join(home, name);
    const denied = err => err.errorCode === 'PRIVATE_FILE' && err.details?.resolvedRoot === work;
    await assert.rejects(hub.readFileSlice({ ...scope, path }), denied);
    await assert.rejects(run({ prompt: 'read fixture', files: [path] }), denied);
  }
  for (const marker of ['[private]', '[error]']) {
    const job = await run({ prompt: marker });
    assert.equal(job.status, marker === '[private]' ? 'completed' : 'failed');
    assert.equal(marker === '[private]' ? job.response : job.error, '••••');
    const archived = readFileSync(join(hub.store.paths.jobsDir, job.jobId + '.json'), 'utf8');
    const streamed = readFileSync(join(hub.store.paths.jobsDir, job.jobId + '.log.jsonl'), 'utf8');
    assert.ok(![JSON.stringify(job), archived, streamed].some(text => text.includes(sentinel)));
  }
  const launches = readFileSync(join(home, 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).filter(e => e.op === 'launch');
  assert.ok(launches.length && launches.every(event => event.hasGlobalKey === false));
});

test('private .env variants stay blocked, PrivacyFilter keeps schema keys intact, and capsule quota respects settings', async t => {
  const { hub, work } = createHub(t);
  const scope = { conversationId: 'sec-env', cwd: work };
  hub.setConversationAccess({ ...scope, workspacePath: work, enabled: true });
  for (const name of ['.env', '.env.local', '.env.production.local']) {
    const file = join(work, name);
    writeFileSync(file, 'SECRET=123\n');
    await assert.rejects(hub.readFileSlice({ ...scope, path: name }), { errorCode: 'PRIVATE_FILE' });
  }
  hub.privacy.remember('model');
  const cleaned = hub.privacy.clean({ model: 'step-5', note: 'my model value' });
  assert.equal(Object.hasOwn(cleaned, 'model'), true);
  assert.equal(cleaned.note, 'my •••• value');
  hub.store.updateSettings({ providerCostUrls: { stepfun: 'https://example.invalid/cost' } });
  const snap = hub.getCapsuleSnapshot(scope);
  assert.notEqual(snap.quota.quotaStatus, 'no_cost_endpoint');
});

