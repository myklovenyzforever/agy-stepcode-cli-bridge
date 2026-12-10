(() => {
const NS = (window.__StepCodePanel ||= {});
const { button, el, formatTime, patchContent, post, setField, setOptions, setText, syncRows } = NS;

const AUTO = '__agent_auto__';
const levels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const fullLabel = '完全放行 — 可执行命令，写入不受当前目录限制';
const permissions = [['read-only', '只读'], ['full-access', fullLabel]];
const defaults = { model: 'defaultModel', reasoningEffort: 'defaultReasoningEffort', sandbox: 'defaultSandbox',
  autoMaxReasoningEffort: 'autoMaxReasoningEffort', uiLockOverride: 'defaultUiLockOverride' };
const modelId = model => model.fullId || (model.provider ? model.provider + '/' + model.id : model.id);

function permissionState(state, shared) {
  const settings = state.settings || {}, own = state.conversationState || {}, effective = state.effectiveDefaults || {};
  const tier = shared ? settings.defaultSandbox || effective.sandbox : own.sandbox || effective.sandbox || settings.defaultSandbox;
  const legacy = shared ? settings.legacySandboxNeedsConfirm : effective.legacySandboxNeedsConfirm ||
    state.legacySandboxNeedsConfirm || own.legacySandboxNeedsConfirm || (!own.sandbox && settings.legacySandboxNeedsConfirm);
  return { tier: tier === 'full-access' ? tier : 'read-only', legacy: Boolean(legacy || tier === 'workspace-write') };
}

function configSummary(state) {
  const effective = state.effectiveDefaults || {};
  const model = effective.agentAutoModel ? '智能选模' : effective.model || '默认模型';
  const effort = effective.agentAutoReasoningEffort ? '智能档位' : effective.reasoningEffort || '默认档位';
  const { tier, legacy } = permissionState(state, !state.conversationId);
  const sandbox = legacy ? '权限待确认' : tier === 'full-access' ? '完全放行' : '只读';
  return [model, effort, sandbox].join(' · ');
}

function createPermissions(root, save) {
  root.innerHTML = `<label>权限<select name="sandbox"></select></label>
    <div class="notice warning migration" hidden><strong>确认旧权限 workspace-write</strong>
    <p>请选择可执行的权限级别。</p><div class="actions"></div></div>`;
  const select = root.querySelector('select'), migration = root.querySelector('.migration');
  select.onchange = () => {
    if (!select.disabled && permissions.some(([tier]) => tier === select.value)) save(select, select.value);
  };
  for (const [tier, label] of permissions) {
    const choose = button(label, () => save(choose, tier));
    migration.querySelector('.actions').append(choose);
  }
  return ({ tier, legacy }) => {
    setOptions(select, permissions, legacy ? '' : tier);
    select.disabled = legacy;
    migration.hidden = !legacy;
  };
}

function createConfigEditor(root, ctx, globalDefaults = false) {
  root.innerHTML = `<div class="field-grid">
    <label>模型<select name="model"></select></label><label>思考档位<select name="reasoningEffort"></select></label>
    <label>智能调档上限<select name="autoMaxReasoningEffort"></select></label>
    <div class="permissions span-all"></div>
  </div>
  <label class="check"><input type="checkbox" name="uiLockOverride">优先采用面板模型与档位</label>
  <div class="actions config-actions"></div>`;
  const fields = Object.fromEntries(Array.from(root.querySelectorAll('[name]'), field => [field.name, field]));
  const isDefault = () => globalDefaults || !ctx.scope.conversationId;
  function save(control, patch, extra = {}) {
    const body = isDefault() ? { settings: Object.fromEntries(Object.entries(patch).map(([k, v]) => [defaults[k], v])) }
      : { ...ctx.scope, conversationState: patch, ...extra };
    return ctx.commit(control, '/api/settings', body, isDefault() ? '新对话默认设置已保存' : '当前对话配置已保存');
  }
  for (const [key, field] of Object.entries(fields)) {
    field.addEventListener('change', () => save(field, { [key]: field.type === 'checkbox' ? field.checked : field.value || null }));
  }
  const permission = createPermissions(root.querySelector('.permissions'), (control, sandbox) => save(control, { sandbox }));
  const actions = root.querySelector('.config-actions');
  const auto = button('智能选择模型与档位', () => save(auto, { model: AUTO, reasoningEffort: AUTO }));
  const inherit = button('跟随默认权限', () => save(inherit, { sandbox: null }));
  const asDefault = button('设为新对话默认', () => save(asDefault, {}, { setAsDefault: true }));
  actions.append(auto, inherit, asDefault);
  if (!globalDefaults) {
    const sync = button('同步模型与档位到 CLI', () => ctx.run(sync, async () => {
      const owner = ctx.scope;
      const result = await post('/api/sync-config', { ...owner, syncToGlobal: true });
      if (owner !== ctx.scope) return;
      ctx.toast(result.synced ? '已同步到 CLI 全局默认' : '当前没有可同步的固定模型或档位');
      await ctx.refresh();
    }));
    actions.append(sync);
  }
  return function update(state) {
    const shared = state.settings || {}, effective = state.effectiveDefaults || {};
    const own = isDefault() ? Object.fromEntries(Object.entries(defaults).map(([key, pref]) => [key, shared[pref]])) : state.conversationState || {};
    const choices = ctx.models.map(m => [modelId(m), (m.displayName || m.id) + (m.provider ? ' · ' + m.provider : '')]);
    const selectedModel = ctx.models.find(m => modelId(m) === own.model ||
      m.id === own.model && m.provider === state.configDefaults?.defaultProvider);
    const selected = selectedModel ? modelId(selectedModel) : own.model || '';
    if (selected && selected !== AUTO && !choices.some(([v]) => v === selected)) choices.push([selected, selected]);
    const inheritOpts = [['', '跟随默认'], [AUTO, '由 Gemini 智能选择']];
    setOptions(fields.model, [...inheritOpts, ...choices], selected);
    const meta = selectedModel || ctx.models.find(m => modelId(m) === effective.fullId);
    const efforts = [...new Set([...(meta?.supportedReasoningEfforts || levels), ...([own.reasoningEffort].filter(v => v && v !== AUTO))])];
    setOptions(fields.reasoningEffort, [...inheritOpts, ...efforts.map(v => [v, v])], own.reasoningEffort);
    setOptions(fields.autoMaxReasoningEffort, ['high', 'xhigh', 'max'].map(v => [v, v]), own.autoMaxReasoningEffort || shared.autoMaxReasoningEffort || 'max');
    permission(permissionState(state, isDefault()));
    setField(fields.uiLockOverride, (own.uiLockOverride ?? shared.defaultUiLockOverride) !== false);
    inherit.hidden = isDefault() || !own.sandbox;
    asDefault.hidden = isDefault();
  };
}

const credentialLabels = { bound: '已绑定', unbound: '尚未绑定', legacy_global: '继承全局' };
const quotaLabels = { no_cost_endpoint: '无费用接口', unbound_key: '尚未绑定密钥', cross_origin_blocked: '跨源需授权', error: '查询失败' };
function balance(quota) {
  if (quota.pending && !quota.quotaStatus) return '查询中';
  if (quotaLabels[quota.quotaStatus]) return quotaLabels[quota.quotaStatus];
  if (quota.unlimited) return '不限额';
  const value = quota.balance ?? quota.remaining;
  if (value == null || value === '' || !Number.isFinite(Number(value))) return '暂无额度数据';
  return Number(value).toLocaleString('zh-CN', { maximumFractionDigits: 6 }) + (quota.currency ? ' ' + quota.currency : '');
}
function quotaTone(row) {
  if (row.quotaStatus === 'error') return 'error';
  if (row.quotaStatus === 'cross_origin_blocked') return 'warning';
  if (row.quotaStatus === 'ok' && !row.unlimited) {
    const pct = row.primary?.remainingPercent;
    if (row.balance === 0 || (pct != null && pct <= 10)) return 'error';
    if (pct != null && pct <= 25) return 'warning';
  }
  return '';
}
function accountRows(state) {
  const quotas = state.providerQuotas || {};
  const rows = new Map(Object.entries(quotas).map(([provider, quota]) => [provider, { ...quota, provider }]));
  for (const summary of state.providersSummary || []) {
    const quota = rows.get(summary.provider);
    rows.set(summary.provider, { ...quota, ...summary, pools: summary.pools?.length ? summary.pools : quota?.pools || [] });
  }
  if (!rows.size && state.quota?.provider) rows.set(state.quota.provider, state.quota);
  return [...rows.values()];
}

function createComparison(root, ctx) {
  function card(row) {
    const node = el('article', 'account');
    node.innerHTML = `<header><h3></h3><span class="provider-id muted"></span></header>
      <strong class="balance"></strong><dl><dt>周期</dt><dd></dd><dt>查询时间</dt><dd></dd><dt>凭据</dt><dd></dd></dl>
      <details><summary></summary><ul></ul></details><div class="account-actions"></div>`;
    const select = button('用于本对话', () => ctx.commit(select, '/api/provider/select',
      { ...ctx.scope, provider: row.provider }, '已用于当前对话'), 'primary');
    const global = button('设为 CLI 全局默认', () => {
      const body = { ...ctx.scope, provider: row.provider, syncToGlobal: true };
      if (!ctx.scope.conversationId) body.modelId = ctx.models.find(m => m.provider === row.provider)?.id;
      return ctx.commit(global, ctx.scope.conversationId ? '/api/provider/select' : '/api/provider-config', body, '已设为 CLI 全局默认');
    });
    node.querySelector('.account-actions').append(select, global);
    return node;
  }
  return function update(state) {
    const rows = accountRows(state);
    root.previousElementSibling.hidden = Boolean(rows.length);
    syncRows(root, rows, row => row.provider, card, (node, row) => {
      setText(node.querySelector('h3'), row.alias || row.name || row.provider);
      setText(node.querySelector('.provider-id'), row.provider + (state.effectiveDefaults?.provider === row.provider ? ' · 当前' : ''));
      const amount = node.querySelector('.balance');
      setText(amount, balance(row));
      amount.className = 'balance ' + quotaTone(row);
      amount.title = row.error || '';
      const [period, at, binding] = node.querySelectorAll('dd');
      setText(period, row.period || row.periodKey || '—');
      setText(at, formatTime(row.checkedAt));
      setText(binding, credentialLabels[row.credentialStatus] || '未知');
      binding.title = [row.credentialOrigin, row.targetCostOrigin].filter(Boolean).join(' → ');
      const pools = row.pools || [], detail = node.querySelector('details');
      detail.hidden = !pools.length;
      setText(detail.querySelector('summary'), '额度池 (' + pools.length + ')');
      patchContent(detail.querySelector('ul'), JSON.stringify(pools), () => {
        const list = document.createDocumentFragment();
        for (const [i, pool] of pools.entries()) {
          const title = pool.poolName || pool.name || '额度池 ' + (i + 1);
          list.append(el('li', '', title + ' · ' + balance({ currency: row.currency, ...pool }) +
            (pool.period || pool.periodKey ? ' · ' + (pool.period || pool.periodKey) : '')));
        }
        return list;
      });
      node.querySelector('.primary').disabled = !ctx.scope.conversationId;
      node.querySelector('.account-actions button:last-child').disabled = !ctx.scope.conversationId && !ctx.models.some(m => m.provider === row.provider);
    });
  };
}

function providerEditor(form, ctx) {
  form.innerHTML = `<div class="field-grid">
    <label>服务商 ID<input name="provider" required></label><label>显示名称<input name="alias"></label>
    <label>模型 ID<input name="modelId" required></label><label>CLI 默认思考档位<select name="defaultThinkingLevel"></select></label>
    <label class="span-all">模型 API 地址<input name="baseUrl" type="url" placeholder="https://…"></label>
    <label class="span-all">允许的模型来源<input name="allowedOrigins" placeholder="多个来源用逗号分隔"></label>
    <label class="span-all">模型密钥<input type="password" name="apiKey" autocomplete="new-password" placeholder="留空保留已绑定的密钥"></label>
    <label class="span-all">费用接口地址<input type="url" name="costApiUrl" placeholder="选填"></label>
    <label class="span-all">费用专用密钥<input type="password" name="costApiKey" autocomplete="new-password" placeholder="选填，留空保留"></label>
  </div>
  <p class="origin-note muted"></p>
  <label class="check"><input type="checkbox" name="allowCrossOriginCostAuth">允许向上述跨源费用接口发送凭据</label>
  <label class="check"><input type="checkbox" name="syncToGlobal">同时设为 CLI 全局默认</label>
  <button class="primary" type="submit">保存服务商</button>`;
  const f = form.elements;
  setOptions(f.defaultThinkingLevel, [['', '使用已有档位'], ...levels.map(v => [v, v])], '');
  let dirty = false, owner, version, editCount = 0;
  const changedFields = new Set();
  function origin(value) { try { return new URL(value).origin; } catch { return ''; } }
  function originsChanged() {
    const model = origin(f.baseUrl.value), cost = origin(f.costApiUrl.value);
    const cross = Boolean(cost && model && cost !== model);
    setText(form.querySelector('.origin-note'), cost ? '模型来源 ' + (model || '—') + ' → 费用来源 ' + cost : '');
    f.allowCrossOriginCostAuth.disabled = !cross;
    if (!cross) f.allowCrossOriginCostAuth.checked = false;
  }
  form.addEventListener('input', event => {
    dirty = true;
    editCount++;
    changedFields.add(event.target.name);
    if (['baseUrl', 'costApiUrl'].includes(event.target.name)) {
      f.allowCrossOriginCostAuth.checked = false;
      changedFields.add('allowCrossOriginCostAuth');
      originsChanged();
    }
    if (event.target === f.syncToGlobal) f.defaultThinkingLevel.disabled = !f.syncToGlobal.checked;
  });
  function fill(conf, state) {
    form.reset();
    f.provider.value = conf.provider || '';
    f.modelId.value = conf.modelId || '';
    f.alias.value = conf.alias || conf.name || '';
    f.baseUrl.value = conf.baseUrl || '';
    f.allowedOrigins.value = (conf.allowedOrigins || []).join(', ');
    f.costApiUrl.value = conf.costApiUrl || '';
    f.defaultThinkingLevel.value = state.configDefaults?.defaultThinkingLevel || '';
    f.defaultThinkingLevel.disabled = true;
    f.allowCrossOriginCostAuth.checked = conf.allowCrossOriginCostAuth === true;
    changedFields.clear();
    originsChanged();
  }
  f.provider.addEventListener('change', () => {
    const provider = f.provider.value.trim(), state = ctx.state;
    const match = state.providerConfig?.provider === provider ? state.providerConfig :
      { provider, modelId: ctx.models.find(m => m.provider === provider)?.id, alias: accountRows(state).find(r => r.provider === provider)?.alias };
    fill(match, state);
    dirty = true;
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    const scope = ctx.scope, submittedEdit = editCount;
    const body = { ...scope, provider: f.provider.value.trim(), modelId: f.modelId.value.trim(), syncToGlobal: f.syncToGlobal.checked };
    for (const key of ['baseUrl', 'apiKey', 'costApiKey', 'alias']) {
      if (f[key].value.trim()) body[key] = f[key].value.trim();
    }
    if (body.syncToGlobal && f.defaultThinkingLevel.value) body.defaultThinkingLevel = f.defaultThinkingLevel.value;
    if (changedFields.has('costApiUrl') || f.costApiUrl.value) body.costApiUrl = f.costApiUrl.value.trim();
    if (changedFields.has('allowCrossOriginCostAuth') || f.costApiUrl.value) body.allowCrossOriginCostAuth = f.allowCrossOriginCostAuth.checked;
    const origins = f.allowedOrigins.value.split(/[,\s，]+/).filter(Boolean);
    if (origins.length) body.allowedOrigins = origins;
    else if (changedFields.has('allowedOrigins') && origin(body.baseUrl)) body.allowedOrigins = [origin(body.baseUrl)];
    ctx.run(form.querySelector('[type=submit]'), async () => {
      await post('/api/provider-config', body);
      if (ctx.scope !== scope) return;
      for (const key of ['apiKey', 'costApiKey']) if (f[key].value.trim() === body[key]) f[key].value = '';
      if (submittedEdit === editCount) {
        f.syncToGlobal.checked = false;
        f.defaultThinkingLevel.disabled = true;
        changedFields.clear();
        dirty = false;
        version = null;
      }
      ctx.toast('服务商配置已保存');
      await ctx.refresh();
    });
  });
  return function update(state) {
    const conf = state.providerConfig || {}, next = JSON.stringify(conf);
    if (owner !== ctx.scope || !dirty && version !== next && !form.contains(document.activeElement)) {
      fill(conf, state);
      owner = ctx.scope;
      version = next;
      dirty = false;
    }
  };
}

function localCapsuleHidden(state, scope) {
  return Boolean(scope.conversationId ? state.conversationState?.capsuleHidden : state.draftCapsuleHidden);
}

function createSettings(root, ctx) {
  root.innerHTML = `<section class="card"><div class="section-head"><h2>账户额度</h2><button type="button" id="refresh-quota">刷新额度</button></div>
    <p class="muted">暂无账户额度</p><div class="accounts"></div></section>
    <details class="card"><summary>配置服务商</summary><form class="provider-form stack" autocomplete="off"></form></details>
    <section class="card current-policy"><h2>当前对话权限</h2><div class="permissions"></div></section>
    <details class="card" id="default-settings"><summary>新对话默认设置</summary>
      <label class="check"><input name="defaultStepCodeEnabled" type="checkbox">新对话默认开启 StepCode</label><div class="default-config stack"></div></details>
    <section class="card capsule-settings"><h2>胶囊显示</h2><div class="actions">
      <button type="button" class="local-capsule"></button><button type="button" class="global-capsule"></button></div>
      <label>停靠位置<select name="dock"><option value="dual">主窗口顶栏</option><option value="composer">聊天输入框</option></select></label></section>
    <details class="card"><summary>外观与运行策略</summary><form class="policy-form stack">
      <label>外观<select name="uiTheme"><option value="auto">跟随宿主</option><option value="light">浅色</option><option value="dark">深色</option></select></label>
      <label>前台等待（秒）<input type="number" name="defaultWaitSec" required min="0" max="120"></label>
      <label>空闲超时（秒，0 为不限）<input type="number" name="idleTimeoutSec" required min="0" max="86400"></label>
      <label>任务时限（秒，0 为不限）<input type="number" name="maxRuntimeSec" required min="0" max="86400"></label>
      <label class="check"><input name="syncToConfigToml" type="checkbox">更改新对话默认模型与档位时同步到 CLI</label>
      <button type="submit">保存运行策略</button></form></details>
    <details class="card" id="diagnostics"><summary>本地诊断</summary><dl class="diagnostic-rows"></dl></details>`;
  const $ = selector => root.querySelector(selector);
  const accounts = createComparison($('.accounts'), ctx), provider = providerEditor($('.provider-form'), ctx);
  const config = createConfigEditor($('.default-config'), ctx, true);
  const currentPermissions = createPermissions($('.current-policy .permissions'), (control, sandbox) => {
    const body = ctx.scope.conversationId ? { ...ctx.scope, conversationState: { sandbox } } : { settings: { defaultSandbox: sandbox } };
    return ctx.commit(control, '/api/settings', body, '权限已保存');
  });
  const local = $('.local-capsule'), global = $('.global-capsule'), dock = $('[name=dock]');
  local.onclick = () => ctx.capsule(local, localCapsuleHidden(ctx.state, ctx.scope));
  global.onclick = () => ctx.capsule(global, ctx.state.settings?.enableWindowOverlay === false, 'all');
  dock.onchange = () => ctx.commit(dock, '/api/settings', { settings: { capsuleDockMode: dock.value } }, '已更新胶囊停靠位置');
  const refresh = $('#refresh-quota');
  refresh.onclick = () => ctx.commit(refresh, '/api/refresh', { ...ctx.scope }, '账户额度已刷新');
  const enabled = $('[name=defaultStepCodeEnabled]');
  enabled.onchange = () => ctx.commit(enabled, '/api/settings', { settings: { defaultStepCodeEnabled: enabled.checked } }, '新对话默认开关已保存');
  const policy = $('.policy-form'), f = policy.elements;
  f.uiTheme.onchange = () => ctx.commit(f.uiTheme, '/api/settings', { settings: { uiTheme: f.uiTheme.value } }, '外观已更新');
  let edits = new Set(), policyOwner;
  policy.addEventListener('input', e => edits.add(e.target.name));
  policy.onsubmit = event => {
    event.preventDefault();
    const settings = { syncToConfigToml: f.syncToConfigToml.checked };
    for (const name of ['defaultWaitSec', 'idleTimeoutSec', 'maxRuntimeSec']) settings[name] = f[name].valueAsNumber;
    ctx.run(policy.querySelector('button'), async () => {
      await post('/api/settings', { settings });
      edits.clear();
      ctx.toast('运行策略已保存');
      await ctx.refresh();
    });
  };
  return {
    update(state) {
      accounts(state); provider(state); config(state);
      setText($('.current-policy h2'), ctx.scope.conversationId ? '当前对话权限' : '新对话默认权限');
      currentPermissions(permissionState(state, !ctx.scope.conversationId));
      const s = state.settings || {}, diag = state.diagnostics || {};
      if (policyOwner !== ctx.scope) { edits.clear(); policyOwner = ctx.scope; }
      const scope = ctx.scope.conversationId ? '当前对话' : '当前新建页草稿';
      setText(local, (localCapsuleHidden(state, ctx.scope) ? '显示' : '隐藏') + scope + '胶囊');
      setText(global, s.enableWindowOverlay === false ? '恢复所有窗口胶囊' : '所有窗口仅使用侧栏');
      setField(dock, s.capsuleDockMode === 'composer' ? 'composer' : 'dual');
      dock.disabled = s.enableWindowOverlay === false;
      setField(enabled, s.defaultStepCodeEnabled);
      for (const [name, fallback] of Object.entries({ uiTheme: 'auto', defaultWaitSec: 90, idleTimeoutSec: 0, maxRuntimeSec: 0, syncToConfigToml: false })) {
        if (!edits.has(name) || name === 'uiTheme') setField(f[name], s[name] ?? fallback);
      }
      const health = state.persistenceHealth ?? diag.persistenceHealth;
      const transaction = state.incompleteTransaction ?? diag.incompleteTransaction ?? diag.configTransaction;
      const rows = [['持久化状态', health], ['未完成的配置事务', transaction], ['CDP 连接错误', diag.cdp?.connectionError],
        ['CDP 注入错误', diag.cdp?.injectionError], ['RPC 连接', diag.connected == null ? '未知' : diag.connected ? '已连接' : '待唤醒'],
        ['元数据错误', diag.metadataError]];
      patchContent($('.diagnostic-rows'), JSON.stringify(rows), () => {
        const list = document.createDocumentFragment();
        for (const [key, value] of rows) list.append(el('dt', '', key), el('dd', '', value == null ? '无' :
          typeof value === 'object' ? JSON.stringify(value, null, 2) : value));
        return list;
      });
    },
    diagnostics() { $('#diagnostics').open = true; $('#diagnostics summary').focus(); }
  };
}

Object.assign(NS, { configSummary, createConfigEditor, localCapsuleHidden, createSettings });
})();
