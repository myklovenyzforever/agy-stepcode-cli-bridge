import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { BridgeStore, HISTORY_SEARCH_SCOPE } from './store.mjs';
import { AGENT_AUTO, AUTO_MAX_REASONING_EFFORTS, DEFAULT_AUTO_MAX_REASONING_EFFORT, apiError, canonicalSandbox, resolveWorkspacePath, retryTransient, REASONING_EFFORTS, resolveStepCodeHomeDir, STEP5_SWEET_SPOT_EFFORT } from './paths.mjs';
import { StepCodeClientPool, fetchStepCodeQuota, readLocalCatalog, resolveStepCodeLaunchSpec } from './stepcode-client.mjs';
import { costPolicy, endpoint, modelRef, normalizeBaseUrl, normalizeModel, PrivacyFilter, updateProviderConfigAsync, writeConfigDefaults } from './stepcode-config.mjs';
import { JobRunner } from './job-runner.mjs';
import { readFileSlice } from './file-tools.mjs';

async function readJsonLimited(response, maxBytes = 4 * 1024 * 1024) {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error('接口响应体积超过安全上限。');
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } finally { reader.releaseLock(); }
  return JSON.parse(Buffer.concat(chunks, total).toString('utf8'));
}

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

  const payload = await readJsonLimited(response).catch(() => null);
  if (!Array.isArray(payload?.data)) throw new Error('模型接口返回格式无效，未收到模型列表。');
  return payload.data.some((entry) => entry?.id === modelId || entry?.id === `${provider}/${modelId}`);
}

function providerConfigView(account, settings = {}) {
  return { ...account.providerConfig, ...costPolicy(account, settings) };
}

function quotaSnapshot(account, cache, settings) {
  const policy = costPolicy(account, settings);
  const status = policy.costApiUrlError ? 'error' : !policy.resolvedCostUrl ? 'no_cost_endpoint' : policy.crossOriginConsentRequired ? 'cross_origin_blocked' :
    !account.costApiKey && !account.apiKey ? 'unbound_key' : null;
  return cache.latest || { provider: account.providerConfig.provider, available: false, pending: !status,
    quotaStatus: status, balance: null, currency: null, period: null, pools: [], checkedAt: null };
}

const idOf = (value) => typeof value === 'string' && value.trim() || null;
const scopeKey = (p) => JSON.stringify([idOf(p.windowId), idOf(p.draftId)]);

function pinnedModel(value, defaultProvider) {
  if (typeof value !== 'string' || !value.trim()) return value;
  if (value.trim() === AGENT_AUTO) return AGENT_AUTO;
  const { provider, id } = modelRef(value, defaultProvider);
  if (!id) throw new Error('模型 ID 无效。');
  return `${provider}/${id}`;
}

export class StepCodeBridgeHub {
  constructor({ dataDir, env = process.env, ...options } = {}) {
    this.instanceId = options.instanceId || randomUUID();
    this.bootGen = options.bootGen || Date.now();
    this.processBirth = options.processBirth ?? null;
    this.draining = false;
    this.drainDeadline = null;
    this.pendingTtlMs = Math.max(1, Number(options.pendingTtlMs ?? options.pendingTTL ?? env.AGY_STEPCODE_PENDING_TTL_MS) || 600000);
    this.protocolSilenceMs = Math.max(1, Number(options.protocolSilenceMs ?? env.AGY_STEPCODE_PROTOCOL_SILENCE_MS) || 120000);
    this.probeTimeoutMs = Math.max(1, Number(options.probeTimeoutMs ?? env.AGY_STEPCODE_PROBE_TIMEOUT_MS) || 5000);
    this.windows = new Map();
    this.draftWindows = new Map();
    this.draftHidden = new Map();
    this.pending = new Map();
    this.pendingByDraft = new Map();
    this.claimingTokens = new Set();
    this.claimingConversations = new Set();
    this.env = env;
    this.home = resolveStepCodeHomeDir(env);
    this.privacy = new PrivacyFilter();
    this.generation = 0;
    this.refreshLocal(true);
    this.store = new BridgeStore(dataDir, (v) => this.privacy.clean(v), {
      maxJobLogBytes: options.maxJobLogBytes ?? env.AGY_STEPCODE_MAX_JOB_LOG_BYTES,
      maxTotalLogBytes: options.maxTotalLogBytes ?? env.AGY_STEPCODE_MAX_TOTAL_LOG_BYTES,
      maxJobPatchBytes: options.maxJobPatchBytes ?? env.AGY_STEPCODE_MAX_JOB_PATCH_BYTES,
      maxTotalPatchBytes: options.maxTotalPatchBytes ?? env.AGY_STEPCODE_MAX_TOTAL_PATCH_BYTES,
    });
    this.pool = new StepCodeClientPool({ env, maxWorkers: options.maxWorkers });
    this.runner = new JobRunner(this);
    this.activeId = null;
    this.pruneTimer = setInterval(() => this.prunePending(), Math.min(this.pendingTtlMs, 60000));
    this.pruneTimer.unref();
  }

  refreshLocal(force = false) {
    const signature = ['config.toml','models.json','auth.json','.bridge-config-transaction.json'].map((file) => {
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
    this.store?.changed();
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
          this.store.changed();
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
    return this.refreshAccount(this.providerState(conversationId), forceRefresh);
  }

  async refreshAccount({ account, settings, cache }, forceRefresh) {
    const quota = await fetchStepCodeQuota({ local: account, settings, privacy: this.privacy, cache, forceRefresh });
    if (cache.latest?.checkedAt !== quota.checkedAt || cache.latest?.quotaStatus !== quota.quotaStatus) this.store.changed();
    cache.latest = quota;
    return cache.latest;
  }

  async testConnection(params = {}) {
    try {
      this.refreshLocal();
      const cid = this.resolveTargetConversationId(params);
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
      const quotaStatus = quota?.quotaStatus || 'error';
      const modelLabel = agentAutoModel ? `按需分配（兜底 ${model}）` : model;
      const effortLabel = agentAutoReasoningEffort ? `按需调档（≤${maxAutoReasoningEffort}）` : reasoningEffort;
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

  providerState(cid, override) {
    const { provider, modelId } = override || this.resolveEffectiveParams({ conversationId: cid });
    const account = this.local.credentials(provider, modelId);
    const settings = this.store.getSettings();
    const owner = settings.costApiProvider || this.local.providerConfig.provider;
    if (provider !== owner) settings.costApiUrl = Object.hasOwn(settings.providerCostUrls, provider) ? settings.providerCostUrls[provider] : '';
    let cache = this.quotas.get(provider);
    if (!cache) { cache = {}; this.quotas.set(provider, cache); }
    return { account, settings, cache };
  }

  setActiveConversation(cid, windowId) {
    const id = idOf(cid);
    if (id) this.activeId = id; // Wave 1 compatibility for the legacy injector display.
    windowId = idOf(windowId);
    if (windowId && this.windows.get(windowId) !== id) {
      this.windows.set(windowId, id);
      this.store.changed();
    }
  }

  upsertConversationMeta(cid, patch) { return this.store.upsertConversationMeta(cid, this.privacy.clean(patch)); }

  registerWindow(params = {}) {
    const windowId = idOf(params.windowId);
    if (!windowId || !Object.hasOwn(params, 'conversationId')) throw apiError('WINDOW_REQUIRED', '请传 windowId 及 conversationId，草稿页传 null。');
    const cid = idOf(params.conversationId);
    if (params.claimPending === true) {
      this.draftWindows.delete(windowId);
      return this.setConversationAccess(params);
    }
    if (cid) {
      this.draftWindows.delete(windowId);
      this.upsertConversationMeta(cid, { workspacePath: params.workspacePath, title: params.conversationTitle });
    } else if (idOf(params.draftId)) {
      this.draftWindows.set(windowId, {
        windowId,
        draftId: idOf(params.draftId),
        hasSidecar: Boolean(params.hasSidecar),
        focused: Boolean(params.focused),
        updatedAt: Date.now(),
      });
    }
    this.setActiveConversation(cid, windowId);
    return this.capability(params);
  }

  unregisterWindow(windowId) {
    const id = idOf(windowId);
    if (!id) return;
    this.windows.delete(id);
    this.draftWindows.delete(id);
  }

  resolveDraftScope(params = {}) {
    const adopt = params.adoptDraftScope === true || params.adoptDraftScope === '1' || params.adoptDraftScope === 'true';
    if (idOf(params.conversationId) || !adopt) return null;
    const drafts = [...this.draftWindows.values()];
    if (!drafts.length) return null;
    if (drafts.length === 1) return { windowId: drafts[0].windowId, draftId: drafts[0].draftId };
    const withSidecar = drafts.filter((d) => d.hasSidecar);
    if (withSidecar.length === 1) return { windowId: withSidecar[0].windowId, draftId: withSidecar[0].draftId };
    const pool = withSidecar.length > 1 ? withSidecar : drafts;
    const focused = pool.filter((d) => d.focused);
    if (focused.length === 1) return { windowId: focused[0].windowId, draftId: focused[0].draftId };
    return null;
  }

  resolveTargetConversationId(params = {}, required = false) {
    const cid = idOf(params.conversationId), windowId = idOf(params.windowId);
    if (cid && cid !== '__unassigned__') return cid;
    const blank = idOf(params.draftId) || (Object.hasOwn(params, 'conversationId') && params.conversationId !== undefined);
    let matches = [];
    if (!blank) {
      if (windowId && this.windows.has(windowId)) {
        const mapped = this.windows.get(windowId);
        if (mapped) return mapped;
      } else if (!idOf(params.draftId) && params.cwd) {
        matches = this.store.workspaceMatches(params.cwd);
        if (matches.length === 1) return matches[0].meta.conversationId;
      }
    }
    if (required || matches.length > 1) throw apiError('CONVERSATION_REQUIRED',
      '请提供当前窗口的 conversationId，先登记 windowId，或提供唯一匹配的工作区 cwd。', {
        conversationId: params.conversationId, windowId: params.windowId, draftId: params.draftId, cwd: params.cwd,
        matches: matches.map((m) => m.meta.conversationId) }, 409);
    return null;
  }

  getConversationAccess(cid) {
    const s = this.store.getSettings(), conv = this.store.getConversationState(cid);
    return { enabled: conv?.enabled ?? conv?.initialEnabled ?? s.defaultStepCodeEnabled, conversationId: cid || null,
      scope: conv?.enabled != null ? 'conversation' : cid ? 'conversation_default' : 'default', defaultStepCodeEnabled: s.defaultStepCodeEnabled };
  }

  removePending(record) {
    this.pending.delete(record.token);
    this.pendingByDraft.delete(scopeKey(record));
    this.store.changed();
  }

  prunePending() {
    for (const record of this.pending.values()) if (record.expiresAt <= Date.now() && !this.claimingTokens.has(record.token)) this.removePending(record);
  }

  pendingRecord(params = {}) {
    this.prunePending();
    const record = this.pending.get(params.pendingToken || this.pendingByDraft.get(scopeKey(params)));
    if (!record || (params.windowId && params.windowId !== record.windowId) || (params.draftId && params.draftId !== record.draftId)) return null;
    return record;
  }

  getPendingNewConversationAccess(params) { return this.pendingRecord(params)?.enabled ?? null; }

  getPendingAccessView(params) {
    const record = this.pendingRecord(params), base = this.getConversationAccess(null);
    return { ...base, enabled: record?.enabled ?? base.enabled, scope: record ? 'pending_new_conversation' : 'default',
      pendingNewConversation: record?.enabled ?? null };
  }

  async claimPendingNewConversationAccess(cid, params = {}) {
    if (params.claimPending !== true) return false;
    const record = this.pendingRecord(params);
    if (!idOf(cid) || !record) throw apiError('PENDING_SCOPE_MISMATCH', '请传新 conversationId 和对应的 pendingToken 或 windowId、draftId。', undefined, 409);
    if (this.claimingTokens.has(record.token) || this.claimingConversations.has(cid)) throw apiError('PENDING_CLAIM_IN_PROGRESS', '此草稿或对话正在持久化。', undefined, 409);
    if (this.store.hasRecordedConversation(cid)) throw apiError('CONVERSATION_ALREADY_EXISTS', '此对话已有持久记录。草稿预授权仍可用于新对话。', { conversationId: cid }, 409);
    this.claimingTokens.add(record.token);
    this.claimingConversations.add(cid);
    try {
      await this.store.saveStateNow(cid, { enabled: record.enabled, workspacePath: params.workspacePath, title: params.conversationTitle }, { createOnly: true });
      this.removePending(record);
      this.setActiveConversation(cid, record.windowId);
      return true;
    } finally { this.claimingTokens.delete(record.token); this.claimingConversations.delete(cid); }
  }

  requireAccess(params) {
    const cid = this.resolveTargetConversationId(params, true);
    const access = this.getConversationAccess(cid);
    if (!access.enabled) throw apiError('STEPCODE_DISABLED', 'STEPCODE_DISABLED：请在 StepCode 胶囊或 StepCode Bridge 面板打开当前对话开关。', { conversationId: cid }, 403);
    return access;
  }

  setConversationAccess(params = {}) {
    const { enabled, defaultStepCodeEnabled } = params;
    if (params.claimPending === true) {
      return this.claimPendingNewConversationAccess(idOf(params.conversationId), params)
        .then(() => ({ ...this.conversationResponse(idOf(params.conversationId), params), claimed: true }));
    }
    if (params.pendingNewConversation === true || params.cancelPending === true ||
      (!idOf(params.conversationId) && (params.pendingToken || params.draftId) && typeof enabled === 'boolean')) {
      if (params.cancelPending !== true && typeof enabled !== 'boolean') throw apiError('INVALID_ACCESS', 'pendingNewConversation 需要布尔值 enabled。');
      let record = this.pendingRecord(params);
      if (params.pendingToken && !record) throw apiError('PENDING_SCOPE_MISMATCH', '草稿令牌已过期或归属不匹配。', undefined, 409);
      if (record && this.claimingTokens.has(record.token)) throw apiError('PENDING_CLAIM_IN_PROGRESS', '草稿正在持久化。', undefined, 409);
      if (params.cancelPending === true || !enabled) {
        if (record) this.removePending(record);
        return { ...this.conversationResponse(null, params), cancelled: Boolean(record) };
      }
      if (!record) {
        const armedAt = Date.now();
        record = { token: randomUUID(), windowId: idOf(params.windowId) || randomUUID(), draftId: idOf(params.draftId) || randomUUID(),
          enabled, armedAt, expiresAt: armedAt + this.pendingTtlMs };
        this.pending.set(record.token, record);
        this.pendingByDraft.set(scopeKey(record), record.token);
        this.store.changed();
      }
      this.setActiveConversation(null, record.windowId);
      return this.conversationResponse(null, record);
    }
    const cid = this.resolveTargetConversationId(params, typeof enabled === 'boolean');
    if (typeof defaultStepCodeEnabled === 'boolean') this.store.updateSettings({ defaultStepCodeEnabled });
    if (cid && typeof enabled === 'boolean') {
      this.store.saveStateNow(cid, { enabled, workspacePath: params.workspacePath, title: params.conversationTitle });
      this.setActiveConversation(cid, params.windowId);
      if (!enabled) for (const rt of this.runner.jobs.values()) {
        if (rt.convId === cid) void this.runner.cancel(rt).catch(() => {});
      }
    }
    return this.conversationResponse(cid, params);
  }

  resolveEffectiveParams({ conversationId, model, reasoningEffort, sandbox, mode, confirmFullAccess = false, forceModel = false } = {}) {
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
      const limit = agentAutoReasoningEffort && !forceModel ? maxAutoReasoningEffort : REASONING_EFFORTS.at(-1);
      const maxRank = REASONING_EFFORTS.indexOf(limit);
      const compatible = REASONING_EFFORTS.filter((level) => supported.includes(level) && REASONING_EFFORTS.indexOf(level) <= maxRank);
      if (agentAutoReasoningEffort && !forceModel && !compatible.length && supported.length) {
        throw apiError('EFFORT_CAP_INCOMPATIBLE', `模型 ${modelId} 不支持不超过上限 ${maxAutoReasoningEffort} 的思考档位，请调高上限或手动选择。`);
      }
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
    const legacy = c?.sandbox != null ? c.legacySandboxNeedsConfirm === true : s.legacySandboxNeedsConfirm;
    const ceiling = c?.sandbox || s.defaultSandbox;
    const requested = canonicalSandbox(sandbox);
    if (sandbox != null && !requested) throw apiError('INVALID_SANDBOX', '请选择 read-only 或 full-access。');
    const readonly = mode === 'ask' || mode === 'review';
    if (mode === 'code' && legacy && confirmFullAccess !== true) throw apiError('SANDBOX_CONFIRMATION_REQUIRED',
      '旧 workspace-write 需要确认。请选择 read-only 或 full-access。full-access 可执行命令并写入 cwd 以外的位置。也可为本次明确传 confirmFullAccess: true。', { conversationId }, 409);
    const permitted = legacy && confirmFullAccess === true ? 'full-access' : ceiling;
    if (!readonly && requested === 'full-access' && permitted !== 'full-access') throw apiError('SANDBOX_PERMISSION_DENIED',
      '当前权限为 read-only。请先在当前对话设置中明确选择 full-access。', { conversationId }, 403);
    return {
      model: provider === cfg.defaultProvider ? id : meta.fullId,
      modelId: id, provider, fullId: meta.fullId,
      reasoningEffort: effectiveEffort,
      sandbox: readonly ? 'read-only' : requested || permitted, legacySandboxNeedsConfirm: Boolean(legacy),
      agentAutoModel, agentAutoReasoningEffort, maxAutoReasoningEffort, autoSelected, source,
    };
  }

  get configDefaults() { return { ...this.local.config, model: this.local.config.defaultModel }; }

  accounts(cid) {
    const selected = this.resolveEffectiveParams({ conversationId: cid });
    const ids = new Set([...this.local.providerIds, ...this.models.map((m) => m.provider), selected.provider]);
    return [...ids].map((provider) => this.providerState(cid, { provider,
      modelId: provider === selected.provider ? selected.modelId : this.models.find((m) => m.provider === provider)?.id }));
  }

  catalogResponse(cid, params = {}) {
    const { account, settings, cache } = this.providerState(cid);
    const providersSummary = this.accounts(cid).map((entry) => {
      const info = providerConfigView(entry.account, entry.settings);
      const quota = quotaSnapshot(entry.account, entry.cache, entry.settings);
      return { ...quota, provider: info.provider, name: info.name, alias: info.alias, credentialStatus: info.credentialStatus,
        credentialOrigin: info.credentialOrigin, targetCostOrigin: info.targetCostOrigin, crossOriginCost: info.crossOriginCost,
        crossOriginConsentRequired: info.crossOriginConsentRequired };
    });
    return { ...this.capability({ ...params, conversationId: cid }), models: this.models, allModelsCount: this.models.length,
      settings, configDefaults: this.configDefaults, quota: quotaSnapshot(account, cache, settings), providersSummary,
      providerQuotas: Object.fromEntries(providersSummary.map((q) => [q.provider, q])), providerConfig: providerConfigView(account, settings),
      diagnostics: { ...this.pool.diagnostics, cdp: this.getCdpStatus?.() ?? { connectedTargets: 0, mountedTargets: 0, connectionError: null, injectionError: null },
        metadataError: this.metadataError, persistenceHealth: { ...this.store.persistenceHealth },
        configTransaction: this.local.incompleteTransaction } };
  }

  capability(params = {}) {
    this.refreshLocal();
    const cid = this.resolveTargetConversationId(params);
    const record = this.pendingRecord(params);
    return { ok: true, conversationId: cid, stepcodeAccess: cid ? this.getConversationAccess(cid) : this.getPendingAccessView(params),
      effectiveDefaults: this.resolveEffectiveParams({ conversationId: cid }), stateVersion: this.store.stateVersion,
      pendingRecord: record && { ...record }, pendingToken: record?.token ?? null,
      pendingNewConversationAccess: record?.enabled ?? null };
  }

  async getModelsAndQuota(params = {}) {
    if (params.compact === true) return this.privacy.clean(this.capability(params));
    this.refreshLocal();
    const cid = this.resolveTargetConversationId(params);
    const force = params.force === true || params.forceRefresh === true;
    const selected = this.providerState(cid);
    const other = this.accounts(cid).filter((v) => v.account.providerConfig.provider !== selected.account.providerConfig.provider);
    const fetchNext = async () => { while (other.length) await this.refreshAccount(other.shift(), force); };
    await Promise.all([this.warmMetadata({ force, conversationId: cid }),
      ...Array.from({ length: Math.min(other.length, 4) }, fetchNext)]);
    return this.privacy.clean(this.catalogResponse(cid, params));
  }

  conversationResponse(cid, params = {}) {
    const state = this.store.getConversationState(cid);
    const base = this.capability({ ...params, conversationId: cid });
    const effective = base.effectiveDefaults;
    const current = state && { ...state, enabled: base.stepcodeAccess.enabled, capsuleHidden: Boolean(state.capsuleHidden),
      hasCustomConfig: [state.enabled, state.model, state.reasoningEffort, state.sandbox, state.uiLockOverride, state.capsuleHidden, state.autoMaxReasoningEffort].some((v) => v != null),
      effectiveDefaults: effective, effectiveModel: effective.model, effectiveSandbox: effective.sandbox,
      effectiveReasoningEffort: effective.reasoningEffort, agentAutoModel: effective.agentAutoModel,
      agentAutoReasoningEffort: effective.agentAutoReasoningEffort, maxAutoReasoningEffort: effective.maxAutoReasoningEffort };
    return { ...base, conversationState: current, conversationStates: current ? { [cid]: current } : {},
      settings: this.providerState(cid).settings, configDefaults: this.configDefaults };
  }

  updateSettings(patch, { syncNow = false, syncToGlobal = false, context = {} } = {}) {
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
    if (syncToGlobal || syncNow || (settings.syncToConfigToml && ['model','defaultModel','reasoningEffort','defaultReasoningEffort'].some((k) => Object.hasOwn(patch,k)))) {
      this.syncSettingsToConfigToml(this.resolveEffectiveParams({}), { syncToGlobal });
    }
    return this.conversationResponse(this.resolveTargetConversationId(context), context);
  }

  async setCapsuleVisibility(params = {}) {
    const { visible } = params, conversationId = idOf(params.conversationId);
    if (typeof visible !== 'boolean') throw apiError('INVALID_VISIBILITY', 'visible must be a boolean');
    const draft = Boolean(idOf(params.windowId) || idOf(params.draftId));
    const appliedScope = params.scope ?? (conversationId ? 'conversation' : draft ? 'draft' : null);
    const undoPayload = { scope: appliedScope };
    let previousVisible;
    if (appliedScope === 'conversation' && conversationId) {
      previousVisible = !this.store.getConversationState(conversationId)?.capsuleHidden;
      this.store.saveStateNow(conversationId, { capsuleHidden: !visible });
      undoPayload.conversationId = conversationId;
    } else if (appliedScope === 'draft' && draft) {
      const key = scopeKey(params);
      previousVisible = !this.draftHidden.has(key);
      if (visible) this.draftHidden.delete(key); else this.draftHidden.set(key, true);
      Object.assign(undoPayload, { windowId: idOf(params.windowId), draftId: idOf(params.draftId) });
      this.store.changed();
    } else if (appliedScope === 'all') {
      const s = this.store.getSettings();
      previousVisible = s.enableWindowOverlay;
      undoPayload.capsuleDockMode = s.capsuleDockMode;
      this.store.updateSettings({ enableWindowOverlay: visible, capsuleDockMode: params.capsuleDockMode ||
        (visible && s.capsuleDockMode === 'sidebar' ? 'dual' : s.capsuleDockMode) });
    } else throw apiError('VISIBILITY_SCOPE_REQUIRED', '请传 conversationId、草稿标识，或显式指定 scope=all。');
    undoPayload.visible = previousVisible;
    const effectiveVisible = this.store.getSettings().enableWindowOverlay && visible;
    return { ...this.conversationResponse(conversationId, params), effectiveVisible, appliedScope, scope: appliedScope, previousVisible,
      visible, capsuleHidden: !visible, undoPayload };
  }

  updateConversationState(cid, patch, { setAsDefault = false, syncNow = false, syncToGlobal = false } = {}) {
    if (!idOf(cid)) throw apiError('CONVERSATION_REQUIRED', '需要当前 conversationId。');
    if (patch.sandbox != null && !canonicalSandbox(patch.sandbox)) throw apiError('INVALID_SANDBOX', '请选择 read-only 或 full-access。');
    if (Object.hasOwn(patch, 'model')) patch = { ...patch, model: pinnedModel(patch.model, this.local.config.defaultProvider) };
    const conv = this.store.updateConversationState(cid, this.privacy.clean(patch));
    if (patch.enabled === false) this.setConversationAccess({ conversationId: cid, enabled: false });
    const settings = this.store.getSettings();
    if (setAsDefault) this.store.updateSettings({ defaultModel: conv.model, defaultReasoningEffort: conv.reasoningEffort,
      autoMaxReasoningEffort: conv.autoMaxReasoningEffort ?? settings.autoMaxReasoningEffort,
      ...(conv.sandbox && !conv.legacySandboxNeedsConfirm ? { defaultSandbox: conv.sandbox } : {}), defaultUiLockOverride: conv.uiLockOverride ?? settings.defaultUiLockOverride });
    const resolved = this.resolveEffectiveParams({ conversationId: cid });
    if (syncToGlobal || syncNow) this.syncSettingsToConfigToml(resolved, { syncToGlobal });
    return this.conversationResponse(cid);
  }

  syncSettingsToConfigToml(settings = this.resolveEffectiveParams({}), { syncToGlobal = false } = {}) {
    const autoModel = settings.agentAutoModel === true || settings.model === AGENT_AUTO || settings.modelId === AGENT_AUTO;
    const autoEffort = settings.agentAutoReasoningEffort === true || settings.reasoningEffort === AGENT_AUTO;
    if (autoModel && autoEffort) {
      return { synced: false, reason: 'agent_auto', configDefaults: this.configDefaults };
    }
    const edits = {};
    if (!autoModel) {
      const selected = modelRef(settings.modelId || settings.model, settings.provider || this.local.config.defaultProvider);
      if (selected.provider !== this.local.config.defaultProvider && syncToGlobal !== true) {
        return { synced: false, reason: 'sync_to_global_required', configDefaults: this.configDefaults };
      }
      edits.defaultProvider = selected.provider;
      edits.defaultModel = selected.id;
    }
    if (!autoEffort && REASONING_EFFORTS.includes(settings.reasoningEffort)) edits.defaultThinkingLevel = settings.reasoningEffort;
    if (!Object.keys(edits).length) return { synced: false, reason: 'no_fixed_values', configDefaults: this.configDefaults };
    writeConfigDefaults(this.home, edits);
    this.refreshLocal(true);
    return { synced: true, configDefaults: this.configDefaults };
  }

  async selectProvider(params) {
    this.refreshLocal();
    const cid = this.resolveTargetConversationId(params, true);
    const provider = idOf(params.provider);
    const selected = this.resolveEffectiveParams({ conversationId: cid });
    const candidates = this.models.filter((m) => m.provider === provider);
    const model = params.modelId ? candidates.find((m) => m.id === params.modelId || m.fullId === params.modelId) :
      candidates.find((m) => m.id === selected.modelId) || candidates[0];
    if (!model) throw apiError('MODEL_NOT_FOUND', '此服务商未登记所选模型。', { provider, modelId: params.modelId });
    if (params.syncToGlobal === true) return this.updateProviderConfig({ conversationId: cid, provider, modelId: model.id, syncToGlobal: true });
    this.store.saveStateNow(cid, { model: model.fullId });
    return this.privacy.clean({ ...this.conversationResponse(cid), ...this.catalogResponse(cid) });
  }

  async updateProviderConfig(input) {
    const cid = this.resolveTargetConversationId(input);
    this.privacy.remember(input.apiKey?.trim());
    this.privacy.remember(input.costApiKey?.trim());
    for (const v of [input.baseUrl, input.costApiUrl, ...(Array.isArray(input.allowedOrigins) ? input.allowedOrigins : [])]) {
      if (v && this.privacy.text(v) !== v) throw apiError('INVALID_ENDPOINT', '端点不可包含账户凭据。');
    }
    const commit = () => updateProviderConfigAsync(input, { home: this.home, onCommit: ({ provider, modelId }) => {
      if (cid) this.store.saveStateNow(cid, { model: provider + '/' + modelId });
    } });
    const pending = (this.configWrite || Promise.resolve()).then(commit);
    this.configWrite = pending.catch(() => {});
    await pending;
    this.refreshLocal(true);
    return this.getModelsAndQuota({ ...input, conversationId: cid, force: true, compact: false });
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
    return current.slice(0, limit);
  }

  getHistory(params = {}) {
    const cid = this.resolveTargetConversationId(params);
    const all = params.historyScope === 'all' || params.allConversations === true || params.allConversations === '1';
    const scoped = Object.hasOwn(params, 'conversationId') || params.windowId || params.draftId || params.cwd;
    if (scoped && !cid && !all) return { items: [], groups: [], totalCount: 0, nextCursor: null, hasMore: false, searchScope: HISTORY_SEARCH_SCOPE };
    return this.privacy.clean(this.store.queryHistory({ ...params, conversationId: all ? null : cid,
      currentConversationId: cid, historyScope: all ? 'all' : undefined }));
  }

  async getState(params = {}) {
    this.refreshLocal();
    const cid = this.resolveTargetConversationId(params);
    const view = params.view === 'monitor' || !params.view ? 'workbench' : params.view;
    if (!['workbench', 'history', 'settings', 'capsule'].includes(view)) throw apiError('INVALID_VIEW', '未知面板视图。');
    if (view === 'capsule') return this.getCapsuleSnapshot({ ...params, conversationId: cid });
    const resolvedDraftScope = cid ? null : this.resolveDraftScope(params);
    const effectiveParams = resolvedDraftScope ? { ...params, ...resolvedDraftScope } : params;
    const jobs = this.store.listActiveJobs(), own = jobs.filter((j) => j.conversationId === cid);
    const limit = Math.max(1, Math.min(200, Number(params.historyLimit ?? params.limit) || 120));
    const base = { ...this.conversationResponse(cid, effectiveParams), view, otherWindowActiveCount: jobs.length - own.length,
      draftCapsuleHidden: this.draftHidden.has(scopeKey(effectiveParams)),
      ...(resolvedDraftScope ? { resolvedDraftScope } : {}),
      now: new Date().toISOString() };
    if (view === 'settings') {
      return this.privacy.clean({ ...base, ...await this.getModelsAndQuota({ ...effectiveParams, compact: false }) });
    }
    if (view === 'history') {
      const page = this.getHistory({ ...params, limit });
      return this.privacy.clean({ ...base, ...page, history: page.items, conversationGroups: page.groups, stateVersion: this.store.stateVersion });
    }
    const { account, settings, cache } = this.providerState(cid);
    void this.warmMetadata({ conversationId: cid }).catch(() => {});
    const conversationHistory = cid ? this.store.listConversationHistory(cid, { limit, search: params.search, model: params.model }) : [];
    const result = { ...base, activeJobs: own, conversationActiveJobs: own, conversationHistory,
      history: conversationHistory, conversationGroups: [], threads: this._threadsView(cid), quota: quotaSnapshot(account, cache, settings) };
    // The old panel uses monitor or omits view for its combined settings/history screen.
    if (!params.view || params.view === 'monitor') {
      Object.assign(result, this.catalogResponse(cid, params));
      if (!params.view) {
        const page = this.getHistory({ ...params, limit });
        result.history = page.items;
        result.conversationGroups = page.groups.map((g) => ({ ...g, activeJobs: own.filter((j) => j.conversationId === g.conversationId) }));
      }
    }
    return this.privacy.clean({ ...result, stateVersion: this.store.stateVersion });
  }

  getCapsuleSnapshot(params) {
    // The pre-v2 injector multiplexes small snapshots internally. HTTP always supplies a scope.
    const legacyInjector = params === undefined;
    params ||= {};
    const cid = this.resolveTargetConversationId(params);
    const { account, cache } = this.providerState(cid);
    const jobs = this.store.listActiveJobs();
    const activeJobs = jobs.filter((job) => legacyInjector || job.conversationId === cid).map((job) => ({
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
    const recent = this.store.listRecentFinished({ limit: 40 }).filter((job) => legacyInjector || job.conversationId === cid);
    const states = legacyInjector ? this.store.getAllConversationStates() : this.conversationResponse(cid, params).conversationStates;
    const conversationStates = Object.fromEntries(Object.entries(states).map(([id, state]) => {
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
    const recentFailures = recent.filter((job) => ['failed', 'interrupted', 'unknown_outcome'].includes(job.status)).map((job) => ({
      jobId: job.jobId, conversationId: job.conversationId, status: job.status,
      finishedAt: job.finishedAt, model: job.model, error: job.error || job.archiveError || null,
    }));
    const history = recent.filter((job) => ['completed', 'failed', 'interrupted', 'cancelled', 'unknown_outcome'].includes(job.status)).map((job) => ({
      jobId: job.jobId, conversationId: job.conversationId, status: job.status, finishedAt: job.finishedAt,
    }));
    const settings = this.store.getSettings();
    return this.privacy.clean({
      settings,
      conversationStates,
      ...this.capability({ ...params, conversationId: cid }), view: 'capsule',
      draftCapsuleHidden: this.draftHidden.has(scopeKey(params)), otherWindowActiveCount: jobs.length - activeJobs.length,
      configDefaults: this.configDefaults,
      quota: quotaSnapshot(account, cache, settings),
      activeJobs,
      recentFailures,
      history,
    });
  }

  async publicFile(path, resolvedRoot) {
    const restrictedName = /(?:^|[\\/])(?:\.env(?:\.[^\\/]+)?|AGENTS\.local\.md)$/i;
    const deny = () => apiError('PRIVATE_FILE', '此文件包含私人配置，无法读取 (resolvedRoot=' + resolvedRoot + ')。', { resolvedRoot }, 403);
    if (restrictedName.test(path)) throw deny();
    const inspect = async (p) => {
      try {
        const name = await realpath(p);
        return { name, info: await stat(name, { bigint: true }) };
      } catch (err) {
        if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return { name: resolve(p) };
        throw err;
      }
    };
    const norm = (p) => process.platform === 'win32' ? p.toLowerCase() : p;
    const restricted = ['models.json', 'auth.json', 'step-login.json'].map((name) => join(this.home, name));
    const [candidate, ...privateFiles] = await Promise.all([path, ...restricted, this.store.paths.leaseFile].map(inspect));
    if (restrictedName.test(candidate.name) || privateFiles.some((p) => norm(p.name) === norm(candidate.name) ||
      (candidate.info?.ino && candidate.info.nlink > 1n && p.info?.ino === candidate.info.ino && p.info.dev === candidate.info.dev))) throw deny();
    return candidate.name;
  }

  async readSlice(params) {
    const { conversationId } = this.requireAccess(params);
    const thread = params.threadId ? this.store.getThreads()[params.threadId] : null;
    if (params.threadId && thread?.conversationId !== conversationId) throw apiError('THREAD_NOT_FOUND', '当前对话中找不到该线程。');
    const state = this.store.getConversationState(conversationId);
    const workspace = thread?.cwd || state?.workspacePath || (state?.lastThreadId && this.store.getThreads()[state.lastThreadId]?.cwd);
    const cwd = params.cwd ? resolveWorkspacePath(params.cwd, workspace) : workspace || (isAbsolute(params.path || '') ? dirname(params.path) : null);
    if (!cwd) throw apiError('WORKSPACE_REQUIRED', '相对路径需要会话工作区或显式 cwd。', { resolvedRoot: null });
    const path = resolveWorkspacePath(params.path, cwd);
    return this.privacy.clean(await readFileSlice(await this.publicFile(path, cwd), { ...params, cwd }));
  }

  readFileSlice(params) { return this.readSlice(params); }

  getJobDetail(id, options) { return this.privacy.clean(this.store.getJob(id, options)); }
  async startAndWaitJob(params) {
    if (this.draining) throw apiError('HUB_DRAINING', 'Hub 正在等待现有任务结束，请重新注册客户端。', { drainDeadline: this.drainDeadline }, 503);
    this.refreshLocal();
    return this.privacy.clean(await this.runner.start(params));
  }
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
    clearInterval(this.pruneTimer);
    for (const rt of this.runner.jobs.values()) { rt.cancelled = true; rt.controller?.abort(); }
    await Promise.allSettled([this.pool.close(), ...[...this.runner.jobs.values()].map((rt) => rt.done)]);
    await this.configWrite;
    await this.store.flush();
  }
}
