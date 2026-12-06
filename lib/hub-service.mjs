import { existsSync, realpathSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { BridgeStore, mergeConversationHistory } from './store.mjs';
import { getWorkspaceMatches, resolveStepCodeHomeDir, SANDBOX_MODES } from './paths.mjs';
import { StepCodeClientPool, fetchStepCodeQuota, readLocalCatalog, resolveStepCodeLaunchSpec, updateProviderConfig } from './stepcode-client.mjs';
import { endpoint, modelRef, normalizeModel, PrivacyFilter, readConfigDefaults, writeConfigDefaults } from './stepcode-config.mjs';
import { JobRunner } from './job-runner.mjs';
import { readFileSlice } from './file-tools.mjs';

async function probeModelList({ baseUrl, apiKey }, provider, modelId) {
  if (!baseUrl.trim()) throw new Error('当前服务商未配置 API 地址，请在模型设置中填写。');
  const url = new URL(endpoint(baseUrl, { required: true }));
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/models`;

  let response;
  try {
    response = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
      redirect: 'error',
      signal: AbortSignal.timeout(8_000),
    });
  } catch (err) {
    if (err?.name === 'TimeoutError') throw new Error('模型接口在 8 秒内未响应。');
    throw new Error('无法连接模型接口，请检查 API 地址和网络。');
  }
  if (response.status !== 200) {
    void response.body?.cancel().catch(() => {});
    if (response.status === 404) return null;
    if (response.status === 401 || response.status === 403) {
      throw new Error(`模型接口鉴权失败（HTTP ${response.status}），请检查 API 密钥和权限。`);
    }
    throw new Error(`模型接口请求失败（HTTP ${response.status}）。`);
  }

  const payload = await response.json().catch(() => null);
  if (!Array.isArray(payload?.data)) throw new Error('模型接口返回格式无效，未收到模型列表。');
  return payload.data.some((entry) => entry?.id === modelId || entry?.id === `${provider}/${modelId}`);
}

export class StepCodeBridgeHub {
  constructor({ dataDir, env = process.env } = {}) {
    this.env = env;
    this.home = resolveStepCodeHomeDir(env);
    this.privacy = new PrivacyFilter();
    this.generation = 0;
    this.refreshLocal(true);
    this.store = new BridgeStore(dataDir, (v) => this.privacy.clean(v));
    this.pool = new StepCodeClientPool({ env });
    this.runner = new JobRunner(this);
    this.activeId = null;
  }

  refreshLocal(force = false) {
    const signature = ['config.toml','models.json','auth.json'].map((file) => {
      const st = statSync(join(this.home, file), { throwIfNoEntry: false });
      return st ? `${st.ino}/${st.size}/${st.mtimeMs}` : '';
    }).join('|');
    if (!force && signature === this.signature) return;
    this.signature = signature;
    this.local = readLocalCatalog({ home: this.home, env: this.env, privacy: this.privacy });
    this.models = this.local.models;
    this.metadataAt = 0;
    this.metadataPending = null;
    this.metadataError = null;
    this.quotas = new Map();
    this.generation++;
    this.pool?.refresh();
  }

  async warmMetadata({ force = false, conversationId } = {}) {
    if (this.closed) return;
    this.refreshLocal();
    const generation = this.generation;
    if (!this.metadataPending && (force || Date.now() - this.metadataAt > 60_000)) {
      this.metadataAt = Date.now();
      this.metadataPending = (async () => {
        let worker;
        try {
          worker = await this.pool.acquire(process.cwd(), 'read-only');
          const response = await worker.request('get_available_models');
          if (generation !== this.generation) return;
          const models = new Map();
          for (const raw of response.models || []) {
            const m = normalizeModel(raw, this.local.config.defaultProvider, this.local.config);
            if (m) models.set(m.fullId, m);
          }
          for (const local of this.local.models) {
            const live = models.get(local.fullId);
            models.set(local.fullId, live ? {
              ...live, ...(this.local.configuredIds.has(local.fullId) ? local : {}),
              contextWindow: local.contextWindow || live.contextWindow, maxTokens: local.maxTokens || live.maxTokens,
            } : local);
          }
          this.models = [...models.values()];
          this.metadataError = null;
        } catch (err) {
          if (generation === this.generation) this.metadataError = this.privacy.text(err.message);
        } finally {
          if (worker) this.pool.release(worker);
          if (generation === this.generation) this.metadataPending = null;
        }
      })();
    }
    // Quota has its own deadline and cache; neither call waits for RPC cold start.
    return this.refreshQuota(force, conversationId);
  }

  async refreshQuota(forceRefresh = false, conversationId) {
    const { account, settings, cache } = this.providerState(conversationId || this.activeId);
    const quota = await fetchStepCodeQuota({ local: account, settings, privacy: this.privacy, cache, forceRefresh });
    cache.latest = quota;
    return quota;
  }

  async testConnection({ conversationId } = {}) {
    try {
      this.refreshLocal();
      const cid = this.resolveTargetConversationId({ conversationId });
      const { model, modelId, provider, reasoningEffort } = this.resolveEffectiveParams({ conversationId: cid });
      resolveStepCodeLaunchSpec(this.env);

      const account = this.local.credentials(provider, modelId);
      const startedAt = Date.now();
      const quotaCheck = this.refreshQuota(true, cid).catch(() => null);
      const rpcCheck = this.pool.checkIdleWorker().then((checked) => {
        if (!checked) void this.warmMetadata({ conversationId: cid }).catch(() => {});
      });
      const apiCheck = probeModelList(account, provider, modelId).then(async (modelListed) => {
        if (modelListed === null) {
          const quota = await quotaCheck;
          if (!quota?.available) {
            throw new Error(`模型接口返回 HTTP 404，费用接口也未能验证连接。${quota?.error || ''}`);
          }
        }
        return { modelListed, apiLatencyMs: Math.max(0, Date.now() - startedAt) };
      });
      const [api, quota] = await Promise.all([apiCheck, quotaCheck, rpcCheck]);
      const note = api.modelListed === null ? ' · 费用接口验证' : api.modelListed ? '' : ' · 模型未列出';
      return this.privacy.clean({
        ok: true, provider, model, reasoningEffort, ...api,
        cliFound: true, rpcConnected: this.pool.diagnostics.connected, quota,
        message: `连接正常 · ${model} / ${reasoningEffort} · ${api.apiLatencyMs}ms${note}`,
      });
    } catch (err) {
      return this.privacy.clean({ ok: false, error: err?.message || '连接测试失败。' });
    }
  }

  providerState(cid) {
    const { provider, modelId } = this.resolveEffectiveParams({ conversationId: cid });
    const account = this.local.credentials(provider, modelId);
    const settings = this.store.getSettings();
    const owner = settings.costApiProvider || this.local.providerConfig.provider;
    if (provider !== owner) settings.costApiUrl = Object.hasOwn(settings.providerCostUrls, provider) ? settings.providerCostUrls[provider] : '';
    let cache = this.quotas.get(provider);
    if (!cache) { cache = {}; this.quotas.set(provider, cache); }
    return { account, settings, cache };
  }

  setActiveConversation(cid) { if (typeof cid === 'string' && cid.trim()) this.activeId = cid.trim(); }

  upsertConversationMeta(cid, patch) { return this.store.upsertConversationMeta(cid, this.privacy.clean(patch)); }

  resolveTargetConversationId({ conversationId, cwd } = {}) {
    const cid = String(conversationId || '').trim();
    if (cid) return cid;
    if (this.activeId) return this.activeId;
    if (cwd) {
      const matches = getWorkspaceMatches(cwd, Object.values(this.store.getConversations()));
      if (matches.length === 1) return matches[0].meta.conversationId;
      if (matches.length > 1) throw new Error('多个对话使用同一工作区，请提供 conversationId。');
    }
    return null;
  }

  getConversationAccess(conversationId) {
    const cid = this.resolveTargetConversationId({ conversationId });
    const s = this.store.getSettings();
    const conv = this.store.getConversationState(cid);
    return { enabled: conv?.enabled ?? conv?.initialEnabled ?? s.defaultStepCodeEnabled, conversationId: cid,
      scope: conv?.enabled != null ? 'conversation' : cid ? 'conversation_default' : 'default', defaultStepCodeEnabled: s.defaultStepCodeEnabled };
  }

  requireAccess(params) {
    const access = this.getConversationAccess(this.resolveTargetConversationId(params));
    if (!access.enabled) throw Object.assign(new Error('STEPCODE_DISABLED：当前对话已关闭 StepCode。请在顶栏 StepCode 胶囊或 StepCode Bridge 右侧面板打开当前对话开关。'), { statusCode: 403 });
    return access;
  }

  setConversationAccess({ conversationId, enabled, defaultStepCodeEnabled } = {}) {
    const cid = this.resolveTargetConversationId({ conversationId });
    if (typeof enabled === 'boolean' && !cid) throw new Error('切换当前对话需要 conversationId。');
    if (typeof defaultStepCodeEnabled === 'boolean') this.store.updateSettings({ defaultStepCodeEnabled });
    if (cid && typeof enabled === 'boolean') {
      this.setActiveConversation(cid);
      this.store.setConversationPermission(cid, enabled);
      if (!enabled) for (const rt of this.runner.jobs.values()) {
        if (rt.convId === cid) void this.runner.cancel(rt).catch(() => {});
      }
    }
    return this.conversationResponse(cid);
  }

  resolveEffectiveParams({ conversationId, model, reasoningEffort, sandbox, forceModel = false } = {}) {
    const s = this.store.getSettings(), c = this.store.getConversationState(conversationId), cfg = this.local.config;
    const locked = (c?.uiLockOverride ?? s.defaultUiLockOverride) && !forceModel;
    const name = (!locked && model) || c?.model || s.defaultModel || cfg.defaultModel;
    const { id, provider } = modelRef(name, cfg.defaultProvider);
    const meta = this.models.find((m) => m.id === id && m.provider === provider) || normalizeModel({ id, provider }, provider, cfg);
    const requested = (!locked && reasoningEffort) || c?.reasoningEffort || s.defaultReasoningEffort ||
      (meta.isDefault ? cfg.defaultThinkingLevel : meta.defaultReasoningEffort);
    return { model: provider === cfg.defaultProvider ? id : meta.fullId, modelId: id, provider, fullId: meta.fullId,
      reasoningEffort: meta.supportedReasoningEfforts.includes(requested) ? requested : meta.defaultReasoningEffort,
      sandbox: (!locked && SANDBOX_MODES.includes(sandbox) && sandbox) || c?.sandbox || s.defaultSandbox,
      source: locked ? 'ui_lock' : 'merged' };
  }

  get configDefaults() { return { ...this.local.config, model: this.local.config.defaultModel }; }

  catalogResponse(cid) {
    const { account, settings, cache } = this.providerState(cid);
    return { models: this.models, allModelsCount: this.models.length, settings, stepcodeAccess: this.getConversationAccess(cid),
      configDefaults: this.configDefaults, effectiveDefaults: this.resolveEffectiveParams({ conversationId: cid }),
      quota: cache.latest || { available: false, pending: true },
      providerConfig: { ...account.providerConfig, costApiUrl: settings.costApiUrl },
      diagnostics: { ...this.pool.diagnostics, metadataError: this.metadataError } };
  }

  async getModelsAndQuota({ force = false, forceRefresh = false, conversationId } = {}) {
    const refresh = this.warmMetadata({ force: force || forceRefresh, conversationId });
    if (force || forceRefresh) await refresh;
    else void refresh.catch(() => {});
    const cid = this.resolveTargetConversationId({ conversationId });
    return this.privacy.clean(this.catalogResponse(cid));
  }

  conversationResponse(cid, groups = []) {
    const states = new Map(Object.entries(this.store.getAllConversationStates()));
    for (const group of groups) if (group.state) states.set(group.conversationId, group.state);
    const effectiveDefaults = this.resolveEffectiveParams({ conversationId: cid });
    const state = this.store.getConversationState(cid);
    if (state) states.set(cid, state);
    const conversationStates = Object.fromEntries(Array.from(states, ([id, c]) => {
      const effective = this.resolveEffectiveParams({ conversationId: id });
      return [id, { ...c, enabled: this.getConversationAccess(id).enabled,
        hasCustomConfig: [c.enabled, c.model, c.reasoningEffort, c.sandbox, c.uiLockOverride].some((v) => v != null),
        effectiveModel: effective.model, effectiveSandbox: effective.sandbox, effectiveReasoningEffort: effective.reasoningEffort }];
    }));
    return { ok: true, conversationId: cid, conversationState: state && { ...state, effectiveDefaults }, conversationStates,
      settings: this.providerState(cid).settings, stepcodeAccess: this.getConversationAccess(cid), configDefaults: this.configDefaults, effectiveDefaults };
  }

  updateSettings(patch, { syncNow = false } = {}) {
    patch = { ...patch };
    delete patch.providerCostUrls;
    delete patch.costApiProvider;
    if (patch.costApiUrl !== undefined) {
      patch = { ...patch, costApiUrl: endpoint(patch.costApiUrl) };
      if (patch.costApiUrl !== this.privacy.text(patch.costApiUrl)) throw new Error('费用端点不可包含账户凭据。');
      const provider = this.local.providerConfig.provider;
      patch.costApiProvider = provider;
      patch.providerCostUrls = { ...this.store.getSettings().providerCostUrls, [provider]: patch.costApiUrl };
      this.quotas.delete(provider);
    }
    const settings = this.store.updateSettings(this.privacy.clean(patch));
    if (syncNow || (settings.syncToConfigToml && ['model','defaultModel','reasoningEffort','defaultReasoningEffort'].some((k) => Object.hasOwn(patch,k)))) {
      this.syncSettingsToConfigToml(this.resolveEffectiveParams({}));
    }
    return this.conversationResponse(this.activeId);
  }

  updateConversationState(cid, patch, { setAsDefault = false, syncNow = false } = {}) {
    if (!cid) throw new Error('需要 conversationId。');
    const conv = this.store.updateConversationState(cid, this.privacy.clean(patch));
    if (patch.enabled === false) this.setConversationAccess({ conversationId: cid, enabled: false });
    const settings = this.store.getSettings();
    if (setAsDefault) this.store.updateSettings({ defaultModel: conv.model, defaultReasoningEffort: conv.reasoningEffort,
      defaultSandbox: conv.sandbox ?? settings.defaultSandbox, defaultUiLockOverride: conv.uiLockOverride ?? settings.defaultUiLockOverride });
    if (syncNow || (setAsDefault && settings.syncToConfigToml)) this.syncSettingsToConfigToml(this.resolveEffectiveParams({ conversationId: cid }));
    return this.conversationResponse(cid);
  }

  syncSettingsToConfigToml(settings = this.resolveEffectiveParams({})) {
    const selected = modelRef(settings.modelId || settings.model, settings.provider || this.local.config.defaultProvider);
    writeConfigDefaults(this.home, { defaultProvider: selected.provider, defaultModel: selected.id, defaultThinkingLevel: settings.reasoningEffort });
    this.refreshLocal(true);
    return { synced: true, configDefaults: this.configDefaults };
  }

  updateProviderConfig(input) {
    this.privacy.remember(input.apiKey?.trim());
    for (const v of [input.baseUrl, input.costApiUrl]) {
      if (v && this.privacy.text(v) !== v) throw new Error('端点不可包含账户凭据。');
    }
    const previous = this.store.getSettings();
    const oldOwner = previous.costApiProvider || this.local.providerConfig.provider;
    updateProviderConfig(input, { home: this.home, onCommit: (saved) => {
      const cfg = readConfigDefaults(this.home);
      const owner = modelRef(cfg.defaultModel, cfg.defaultProvider).provider;
      const urls = { ...previous.providerCostUrls, [oldOwner]: previous.costApiUrl };
      if (saved.costApiUrl !== undefined) urls[saved.provider] = saved.costApiUrl;
      this.store.updateSettings({ costApiProvider: owner, costApiUrl: urls[owner] || '', providerCostUrls: urls });
    } });
    this.refreshLocal(true);
    void this.warmMetadata().catch(() => {});
    return this.privacy.clean({ ok: true, ...this.catalogResponse(this.activeId) });
  }

  async getState({ historyLimit = 120, search = '', model = '', conversationId, workspacePath, conversationTitle } = {}) {
    void this.warmMetadata({ conversationId }).catch(() => {});
    const cid = this.resolveTargetConversationId({ conversationId });
    if (cid && conversationId) this.upsertConversationMeta(cid, { workspacePath, title: conversationTitle });
    const limit = Math.max(1, Math.min(200, Number(historyLimit) || 120));
    const activeJobs = this.store.listActiveJobs();
    const groups = this.store.listConversationGroups({ limitPerConv: Math.max(50, limit), search, model });
    return this.privacy.clean({ ...this.catalogResponse(cid), ...this.conversationResponse(cid, groups), now: new Date().toISOString(),
      activeJobs, conversationActiveJobs: cid ? activeJobs.filter((j) => j.conversationId === cid) : activeJobs,
      conversationHistory: cid ? this.store.listConversationHistory(cid, { limit, search, model }) : [],
      history: mergeConversationHistory(groups, limit), conversationGroups: groups, conversations: this.store.getConversations(),
      threads: Object.values(this.store.getThreads()).slice(-30).reverse() });
  }

  publicFile(path) {
    const canonical = (p) => {
      const value = existsSync(p) ? realpathSync.native(p) : resolve(p);
      return process.platform === 'win32' ? value.toLowerCase() : value;
    };
    const candidate = canonical(path);
    const restricted = ['models.json','auth.json','step-login.json'].map((n) => join(this.home, n));
    restricted.push(this.store.paths.leaseFile);
    const file = statSync(candidate, { bigint: true, throwIfNoEntry: false });
    const privateFile = restricted.some((p) => {
      if (canonical(p) === candidate) return true;
      if (!file?.ino || file.nlink < 2n) return false;
      const other = statSync(p, { bigint: true, throwIfNoEntry: false });
      return other?.ino === file.ino && other.dev === file.dev;
    });
    if (privateFile) throw new Error('此文件包含私人配置，无法作为切片或附件读取。');
    return path;
  }

  readSlice(params) {
    this.requireAccess(params);
    return this.privacy.clean(readFileSlice(this.publicFile(params.path), params));
  }

  getJobDetail(id) { return this.privacy.clean(this.store.getJob(id)); }
  async startAndWaitJob(params) { this.refreshLocal(); return this.privacy.clean(await this.runner.start(params)); }
  async waitJob(id, opts) { return this.privacy.clean(await this.runner.wait(id, opts)); }
  async manageThread(params) { return this.privacy.clean(await this.runner.manage(params)); }

  async shutdown() {
    this.closed = true;
    for (const rt of this.runner.jobs.values()) rt.cancelled = true;
    await Promise.allSettled([this.pool.close(), ...[...this.runner.jobs.values()].map((rt) => rt.done)]);
  }
}
