import { existsSync, realpathSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { BridgeStore, mergeConversationHistory } from './store.mjs';
import { AGENT_AUTO, AUTO_MAX_REASONING_EFFORTS, DEFAULT_AUTO_MAX_REASONING_EFFORT, getWorkspaceMatches, REASONING_EFFORTS, resolveStepCodeHomeDir, SANDBOX_MODES, STEP5_SWEET_SPOT_EFFORT } from './paths.mjs';
import { StepCodeClientPool, fetchStepCodeQuota, readLocalCatalog, resolveStepCodeLaunchSpec, updateProviderConfig } from './stepcode-client.mjs';
import { endpoint, modelRef, normalizeBaseUrl, normalizeModel, PrivacyFilter, readConfigDefaults, writeConfigDefaults } from './stepcode-config.mjs';
import { JobRunner } from './job-runner.mjs';
import { readFileSlice } from './file-tools.mjs';

async function probeModelList({ baseUrl, apiKey }, provider, modelId) {
  if (!baseUrl.trim()) throw new Error('当前服务商未配置 API 地址，请在模型设置中填写。');
  const url = new URL(normalizeBaseUrl(baseUrl));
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

function providerConfigView(account, settings = {}) {
  const config = { ...account.providerConfig, costApiUrl: '' };
  if (settings.costApiUrl) {
    try {
      config.costApiUrl = endpoint(settings.costApiUrl);
      config.resolvedCostUrl = new URL(config.costApiUrl).href;
      config.crossOriginCost = Boolean(config.baseUrl && new URL(config.resolvedCostUrl).origin !== new URL(config.baseUrl).origin);
    } catch {
      config.costApiUrl = '';
      config.resolvedCostUrl = '';
      config.costApiUrlError = '费用端点地址无效，请检查端点设置。';
    }
  }
  return config;
}

function quotaSnapshot(account, cache) {
  return { ...(cache.latest || { available: false, pending: true }), provider: account.providerConfig.provider };
}

function pinnedModel(value, defaultProvider) {
  if (typeof value !== 'string' || !value.trim()) return value;
  if (value.trim() === AGENT_AUTO) return AGENT_AUTO;
  const { provider, id } = modelRef(value, defaultProvider);
  if (!id) throw new Error('模型 ID 无效。');
  return `${provider}/${id}`;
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
    this._pendingNewConvAccess = null;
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
    cache.latest = { ...quota, provider: account.providerConfig.provider, checkedAt: cache.time ?? Date.now() };
    return cache.latest;
  }

  async testConnection({ conversationId } = {}) {
    try {
      this.refreshLocal();
      const cid = this.resolveTargetConversationId({ conversationId });
      const resolved = this.resolveEffectiveParams({ conversationId: cid });
      const { model, modelId, provider, reasoningEffort, agentAutoModel, agentAutoReasoningEffort, maxAutoReasoningEffort } = resolved;
      resolveStepCodeLaunchSpec(this.env);

      const { account, settings } = this.providerState(cid);
      const providerInfo = providerConfigView(account, settings);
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
      const rpcConnected = this.pool.diagnostics.connected;
      const rpcStatus = rpcConnected ? 'connected' : 'warming';
      const quotaStatus = quota?.available ? 'ok' : quota?.error ? 'error' : 'unavailable';
      const modelLabel = agentAutoModel ? `智能选模（兜底 ${model}）` : model;
      const effortLabel = agentAutoReasoningEffort ? `智能调档（≤${maxAutoReasoningEffort}）` : reasoningEffort;
      return this.privacy.clean({
        ok: true, provider, model, reasoningEffort, ...api,
        agentAutoModel, agentAutoReasoningEffort, maxAutoReasoningEffort,
        selectionSource: resolved.source, autoSelected: resolved.autoSelected,
        cliFound: true, rpcConnected, rpcStatus, quotaStatus, quota,
        crossOriginCost: Boolean(providerInfo.crossOriginCost),
        message: `连接正常 · ${modelLabel} / ${effortLabel} · ${api.apiLatencyMs}ms${note}${rpcConnected ? '' : ' · RPC 待唤醒/预热中'}`,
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

  getPendingNewConversationAccess() {
    return typeof this._pendingNewConvAccess?.enabled === 'boolean' ? this._pendingNewConvAccess.enabled : null;
  }

  getPendingAccessView() {
    const pending = this.getPendingNewConversationAccess();
    const settings = this.store.getSettings();
    return { enabled: pending ?? settings.defaultStepCodeEnabled, conversationId: null,
      scope: pending !== null ? 'pending_new_conversation' : 'default', defaultStepCodeEnabled: settings.defaultStepCodeEnabled,
      pendingNewConversation: pending };
  }

  claimPendingNewConversationAccess(cid) {
    const conversationId = String(cid || '').trim();
    const armed = this._pendingNewConvAccess;
    if (!conversationId || !armed || this.store.getConversationState(conversationId)) return;
    this._pendingNewConvAccess = null;
    this.store.setConversationPermission(conversationId, armed.enabled);
  }

  requireAccess(params) {
    const explicitCid = String(params?.conversationId || '').trim();
    if (explicitCid) this.claimPendingNewConversationAccess(explicitCid);
    const cid = this.resolveTargetConversationId(params);
    if (cid) this.claimPendingNewConversationAccess(cid);
    const access = this.getConversationAccess(cid);
    if (!access.enabled) throw Object.assign(new Error('STEPCODE_DISABLED：当前对话已关闭 StepCode。请在顶栏 StepCode 胶囊或 StepCode Bridge 右侧面板打开当前对话开关。'), { statusCode: 403 });
    return access;
  }

  setConversationAccess({ conversationId, enabled, defaultStepCodeEnabled, pendingNewConversation = false, claimPending = false } = {}) {
    if (pendingNewConversation && typeof enabled !== 'boolean') {
      throw Object.assign(new Error('pendingNewConversation 需要布尔值 enabled。'), { statusCode: 400 });
    }
    const cid = pendingNewConversation ? null : this.resolveTargetConversationId({ conversationId });
    if (!pendingNewConversation && typeof enabled === 'boolean' && !cid) throw new Error('切换当前对话需要 conversationId。');
    if (typeof defaultStepCodeEnabled === 'boolean') this.store.updateSettings({ defaultStepCodeEnabled });
    if (pendingNewConversation) {
      const defaultEnabled = this.store.getSettings().defaultStepCodeEnabled;
      this._pendingNewConvAccess = enabled === defaultEnabled ? null : { enabled, armedAt: Date.now() };
      return { ...this.conversationResponse(null), stepcodeAccess: this.getPendingAccessView(),
        pendingNewConversationAccess: this.getPendingNewConversationAccess() };
    }
    if (cid && typeof enabled === 'boolean') {
      if (claimPending) this._pendingNewConvAccess = null;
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
    const prefModel = c?.model || s.defaultModel;
    const prefEffort = c?.reasoningEffort || s.defaultReasoningEffort;
    const maxAutoReasoningEffort = AUTO_MAX_REASONING_EFFORTS.includes(c?.autoMaxReasoningEffort)
      ? c.autoMaxReasoningEffort
      : s.autoMaxReasoningEffort || DEFAULT_AUTO_MAX_REASONING_EFFORT;
    const agentAutoModel = prefModel === AGENT_AUTO;
    const agentAutoReasoningEffort = prefEffort === AGENT_AUTO;
    const cleanModel = typeof model === 'string' && model.trim() && model.trim() !== AGENT_AUTO ? model.trim() : null;
    const cleanEffort = REASONING_EFFORTS.includes(reasoningEffort) ? reasoningEffort : null;
    const selectedModel = (agentAutoModel || !locked) && cleanModel
      ? cleanModel
      : agentAutoModel ? cfg.defaultModel : prefModel || cfg.defaultModel;
    const { id, provider } = modelRef(selectedModel, cfg.defaultProvider);
    const meta = this.models.find((m) => m.id === id && m.provider === provider) || normalizeModel({ id, provider }, provider, cfg);
    let requestedEffort = (agentAutoReasoningEffort || !locked) && cleanEffort
      ? cleanEffort
      : agentAutoReasoningEffort
        ? id === 'step-5' ? STEP5_SWEET_SPOT_EFFORT : meta.defaultReasoningEffort
        : prefEffort || (meta.isDefault ? cfg.defaultThinkingLevel : meta.defaultReasoningEffort);
    let cappedFrom = null;
    if (agentAutoReasoningEffort && !forceModel) {
      if (id === 'step-5' && requestedEffort === 'off') requestedEffort = 'low';
      const maxRank = REASONING_EFFORTS.indexOf(maxAutoReasoningEffort);
      const requestedRank = REASONING_EFFORTS.indexOf(requestedEffort);
      if (requestedRank > maxRank) {
        cappedFrom = requestedEffort;
        requestedEffort = maxAutoReasoningEffort;
      }
    }
    let effectiveEffort = requestedEffort;
    const supported = meta.supportedReasoningEfforts || [];
    if (!supported.includes(effectiveEffort)) {
      const limit = agentAutoReasoningEffort ? maxAutoReasoningEffort : REASONING_EFFORTS.at(-1);
      const maxRank = REASONING_EFFORTS.indexOf(limit);
      const compatible = REASONING_EFFORTS.filter((level) => supported.includes(level) && REASONING_EFFORTS.indexOf(level) <= maxRank);
      effectiveEffort = compatible.at(-1) || meta.defaultReasoningEffort || supported.at(-1) || 'off';
      if (!supported.includes(effectiveEffort)) effectiveEffort = supported.at(-1) || 'off';
    }
    const source = forceModel && (cleanModel || cleanEffort)
      ? 'user_forced'
      : !forceModel && (agentAutoModel || agentAutoReasoningEffort)
        ? 'agent_auto'
        : locked ? 'ui_lock' : 'merged';
    const autoSelected = agentAutoModel || agentAutoReasoningEffort
      ? { model: agentAutoModel, effort: agentAutoReasoningEffort, ...(cappedFrom ? { cappedFrom } : {}) }
      : null;
    return {
      model: provider === cfg.defaultProvider ? id : meta.fullId,
      modelId: id, provider, fullId: meta.fullId,
      reasoningEffort: effectiveEffort,
      sandbox: (!locked && SANDBOX_MODES.includes(sandbox) && sandbox) || c?.sandbox || s.defaultSandbox,
      agentAutoModel, agentAutoReasoningEffort, maxAutoReasoningEffort, autoSelected, source,
    };
  }

  get configDefaults() { return { ...this.local.config, model: this.local.config.defaultModel }; }

  catalogResponse(cid) {
    const { account, settings, cache } = this.providerState(cid);
    return { models: this.models, allModelsCount: this.models.length, settings, stepcodeAccess: this.getConversationAccess(cid),
      configDefaults: this.configDefaults, effectiveDefaults: this.resolveEffectiveParams({ conversationId: cid }),
      quota: quotaSnapshot(account, cache),
      providerConfig: providerConfigView(account, settings),
      diagnostics: { ...this.pool.diagnostics, metadataError: this.metadataError } };
  }

  async getModelsAndQuota({ force = false, forceRefresh = false, conversationId } = {}) {
    const explicitCid = String(conversationId || '').trim();
    if (explicitCid) this.claimPendingNewConversationAccess(explicitCid);
    const cid = this.resolveTargetConversationId({ conversationId });
    const refresh = this.warmMetadata({ force: force || forceRefresh, conversationId: cid });
    if (force || forceRefresh) await refresh;
    else void refresh.catch(() => {});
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
      return [id, { ...c, enabled: this.getConversationAccess(id).enabled, capsuleHidden: Boolean(c.capsuleHidden),
        hasCustomConfig: [c.enabled, c.model, c.reasoningEffort, c.autoMaxReasoningEffort, c.sandbox, c.uiLockOverride, c.capsuleHidden].some((v) => v != null),
        agentAutoModel: effective.agentAutoModel,
        agentAutoReasoningEffort: effective.agentAutoReasoningEffort,
        maxAutoReasoningEffort: effective.maxAutoReasoningEffort,
        autoMaxReasoningEffort: c.autoMaxReasoningEffort ?? null,
        effectiveModel: effective.model, effectiveSandbox: effective.sandbox, effectiveReasoningEffort: effective.reasoningEffort }];
    }));
    return { ok: true, conversationId: cid, conversationState: state && { ...state, effectiveDefaults }, conversationStates,
      settings: this.providerState(cid).settings, stepcodeAccess: this.getConversationAccess(cid), configDefaults: this.configDefaults, effectiveDefaults,
      pendingNewConversationAccess: this.getPendingNewConversationAccess() };
  }

  updateSettings(patch, { syncNow = false } = {}) {
    patch = { ...patch };
    for (const key of ['model', 'defaultModel']) {
      if (Object.hasOwn(patch, key)) patch[key] = pinnedModel(patch[key], this.local.config.defaultProvider);
    }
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

  async setCapsuleVisibility({ conversationId, visible } = {}) {
    if (typeof visible !== 'boolean') throw Object.assign(new Error('visible must be a boolean'), { statusCode: 400 });
    const cid = typeof conversationId === 'string' && conversationId.trim() ? conversationId.trim() : null;
    if (cid) {
      this.store.updateConversationState(cid, { capsuleHidden: !visible });
      if (visible === true) {
        const cur = this.store.getSettings();
        if (!cur.enableWindowOverlay || cur.capsuleDockMode === 'sidebar') {
          await this.updateSettings({ enableWindowOverlay: true,
            ...(cur.capsuleDockMode === 'sidebar' ? { capsuleDockMode: 'dual' } : {}) });
        }
      }
      return { ok: true, scope: 'conversation', conversationId: cid, visible, capsuleHidden: !visible,
        ...this.conversationResponse(cid) };
    }
    const cur = this.store.getSettings();
    const res = visible === false
      ? await this.updateSettings({ enableWindowOverlay: false })
      : await this.updateSettings({ enableWindowOverlay: true,
        ...(cur.capsuleDockMode === 'sidebar' ? { capsuleDockMode: 'dual' } : {}) });
    return { ok: true, scope: 'global', visible: Boolean(res.settings.enableWindowOverlay && res.settings.capsuleDockMode !== 'sidebar'), ...res };
  }

  updateConversationState(cid, patch, { setAsDefault = false, syncNow = false } = {}) {
    if (!cid) throw new Error('需要 conversationId。');
    if (Object.hasOwn(patch, 'model')) patch = { ...patch, model: pinnedModel(patch.model, this.local.config.defaultProvider) };
    const conv = this.store.updateConversationState(cid, this.privacy.clean(patch));
    if (patch.enabled === false) this.setConversationAccess({ conversationId: cid, enabled: false });
    const settings = this.store.getSettings();
    if (setAsDefault) this.store.updateSettings({ defaultModel: conv.model, defaultReasoningEffort: conv.reasoningEffort,
      autoMaxReasoningEffort: conv.autoMaxReasoningEffort ?? settings.autoMaxReasoningEffort,
      defaultSandbox: conv.sandbox ?? settings.defaultSandbox, defaultUiLockOverride: conv.uiLockOverride ?? settings.defaultUiLockOverride });
    if (syncNow || (setAsDefault && settings.syncToConfigToml)) this.syncSettingsToConfigToml(this.resolveEffectiveParams({ conversationId: cid }));
    return this.conversationResponse(cid);
  }

  syncSettingsToConfigToml(settings = this.resolveEffectiveParams({})) {
    const autoModel = settings.agentAutoModel === true || settings.model === AGENT_AUTO || settings.modelId === AGENT_AUTO;
    const autoEffort = settings.agentAutoReasoningEffort === true || settings.reasoningEffort === AGENT_AUTO;
    if (autoModel && autoEffort) {
      return { synced: false, reason: 'agent_auto', configDefaults: this.configDefaults };
    }
    const edits = {};
    if (!autoModel) {
      const selected = modelRef(settings.modelId || settings.model, settings.provider || this.local.config.defaultProvider);
      edits.defaultProvider = selected.provider;
      edits.defaultModel = selected.id;
    }
    if (!autoEffort && REASONING_EFFORTS.includes(settings.reasoningEffort)) edits.defaultThinkingLevel = settings.reasoningEffort;
    if (!Object.keys(edits).length) return { synced: false, reason: 'no_fixed_values', configDefaults: this.configDefaults };
    writeConfigDefaults(this.home, edits);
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

  _enrichThread(thread, recentJobs = []) {
    const conv = thread.conversationId ? this.store.getConversationState(thread.conversationId) : null;
    const recent = recentJobs.find((job) => job.threadId && job.threadId === thread.threadId);
    return {
      ...thread,
      title: thread.title || conv?.title || recent?.promptPreview?.slice(0, 48) || `线程 ${String(thread.threadId || '').slice(0, 8)}`,
      model: thread.model || recent?.model || conv?.model || null,
      modelFullId: thread.modelFullId || recent?.modelFullId || null,
      reasoningEffort: thread.reasoningEffort || recent?.reasoningEffort || conv?.reasoningEffort || null,
      sandbox: thread.sandbox || recent?.sandbox || conv?.sandbox || null,
      updatedAt: thread.updatedAt || recent?.updatedAt || null,
    };
  }

  _threadsView(conversationId, limit = 30) {
    const recentJobs = [...this.store.listRecentFinished({ limit: 100 }), ...this.store.listActiveJobs()];
    const threads = Object.values(this.store.getThreads())
      .filter((thread) => typeof thread?.threadId === 'string' && thread.threadId)
      .map((thread) => this._enrichThread(thread, recentJobs))
      .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
    const current = conversationId ? threads.filter((thread) => thread.conversationId === conversationId) : [];
    const others = conversationId ? threads.filter((thread) => thread.conversationId !== conversationId) : threads;
    return [...current, ...others].slice(0, limit);
  }

  async getState({ historyLimit = 120, search = '', model = '', view = '', conversationId, workspacePath, conversationTitle } = {}) {
    const explicitCid = String(conversationId || '').trim();
    if (explicitCid) this.claimPendingNewConversationAccess(explicitCid);
    const cid = this.resolveTargetConversationId({ conversationId });
    void this.warmMetadata({ conversationId: cid }).catch(() => {});
    if (cid && explicitCid) this.upsertConversationMeta(cid, { workspacePath, title: conversationTitle });
    const limit = Math.max(1, Math.min(200, Number(historyLimit) || 120));
    const activeJobs = this.store.listActiveJobs();
    const conversationHistory = cid ? this.store.listConversationHistory(cid, { limit, search, model }) : [];
    const monitorView = view === 'monitor';
    const groups = monitorView ? [] : this.store.listConversationGroups({ limitPerConv: Math.max(50, limit), search, model });
    return this.privacy.clean({ ...this.catalogResponse(cid), ...this.conversationResponse(cid, groups), now: new Date().toISOString(),
      activeJobs, conversationActiveJobs: cid ? activeJobs.filter((j) => j.conversationId === cid) : activeJobs,
      conversationHistory,
      history: monitorView ? conversationHistory : mergeConversationHistory(groups, limit),
      conversationGroups: groups,
      conversations: this.store.getConversations(),
      threads: this._threadsView(cid) });
  }

  getCapsuleSnapshot({ conversationId } = {}) {
    const cid = this.resolveTargetConversationId({ conversationId });
    const { account, cache } = this.providerState(cid);
    const activeJobs = this.store.listActiveJobs().map((job) => ({
      jobId: job.jobId,
      conversationId: job.conversationId,
      model: job.model,
      ...(job.modelFullId ? { modelFullId: job.modelFullId } : {}),
      reasoningEffort: job.reasoningEffort,
      selectionSource: job.selectionSource || null,
      autoSelected: job.autoSelected || null,
      phase: job.phase,
      lastStep: job.lastStep || '',
      startedAt: job.createdAt,
      durationMs: job.durationMs,
      liveTokPerSec: Number(job.speed?.liveTokPerSec) || 0,
      avgTokPerSec: Number(job.speed?.avgTokPerSec) || 0,
    }));
    const recent = this.store.listRecentFinished({ limit: 40 });
    const conversationStates = Object.fromEntries(Object.entries(this.store.getAllConversationStates()).map(([id, state]) => {
      const effective = this.resolveEffectiveParams({ conversationId: id });
      return [id, {
        ...state,
        capsuleHidden: Boolean(state.capsuleHidden),
        effectiveModel: effective.model,
        effectiveReasoningEffort: effective.reasoningEffort,
        effectiveSandbox: effective.sandbox,
        agentAutoModel: effective.agentAutoModel,
        agentAutoReasoningEffort: effective.agentAutoReasoningEffort,
        maxAutoReasoningEffort: effective.maxAutoReasoningEffort,
        autoMaxReasoningEffort: state.autoMaxReasoningEffort ?? null,
      }];
    }));
    const recentFailures = recent.filter((job) => ['failed', 'interrupted'].includes(job.status)).map((job) => ({
      jobId: job.jobId, conversationId: job.conversationId, status: job.status,
      finishedAt: job.finishedAt, model: job.model, error: job.error || job.archiveError || null,
    }));
    const history = recent.filter((job) => ['completed', 'failed', 'interrupted', 'cancelled'].includes(job.status)).map((job) => ({
      jobId: job.jobId, conversationId: job.conversationId, status: job.status, finishedAt: job.finishedAt,
    }));
    return this.privacy.clean({
      settings: this.store.getSettings(),
      conversationStates,
      pendingNewConversationAccess: this.getPendingNewConversationAccess(),
      configDefaults: this.configDefaults,
      quota: quotaSnapshot(account, cache),
      activeJobs,
      recentFailures,
      history,
    });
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
  async manageThread(params) {
    const result = await this.runner.manage(params);
    const recentJobs = [...this.store.listRecentFinished({ limit: 100 }), ...this.store.listActiveJobs()];
    if (Array.isArray(result.threads)) result.threads = result.threads.map((thread) => this._enrichThread(thread, recentJobs));
    if (result.thread) result.thread = this._enrichThread(result.thread, recentJobs);
    return this.privacy.clean(result);
  }

  async shutdown() {
    this.closed = true;
    for (const rt of this.runner.jobs.values()) rt.cancelled = true;
    await Promise.allSettled([this.pool.close(), ...[...this.runner.jobs.values()].map((rt) => rt.done)]);
  }
}
