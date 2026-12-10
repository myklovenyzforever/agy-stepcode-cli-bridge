import { createHash } from 'node:crypto';
import { costPolicy, PrivacyFilter, readLocalCatalog } from './stepcode-config.mjs';

const defaultCache = {};
const MAX_QUOTA_RESPONSE_BYTES = 4 * 1024 * 1024;
const number = (value) => (typeof value === 'number' || (typeof value === 'string' && value.trim())) && Number.isFinite(Number(value)) ? Number(value) : null;

async function readJsonLimited(res, maxBytes = MAX_QUOTA_RESPONSE_BYTES) {
  if (!res.body) return res.json();
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error('quota response too large');
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } finally { reader.releaseLock(); }
  return JSON.parse(Buffer.concat(chunks, total).toString('utf8'));
}

function budget(raw) {
  const total = number(raw?.total), used = number(raw?.used);
  const unlimited = raw?.unlimited === true;
  const remaining = number(raw?.remaining) ?? (total != null && used != null ? Math.max(0, Number((total - used).toFixed(4))) : null);
  const currency = raw?.cost_currency ?? raw?.currency ?? null;
  const period = raw?.period_key ?? raw?.period ?? null;
  const usedPercent = total > 0 && used != null ? Math.max(0, Math.min(100, Math.round(used / total * 100))) : null;
  return { poolName: raw?.pool_name ?? null, unlimited, total, used, remaining, balance: remaining, currency,
    period, periodKey: period, totalCalls: number(raw?.total_calls), totalTokens: number(raw?.total_tokens),
    cacheReadTokens: number(raw?.cache_read_tokens), reasoningTokens: number(raw?.reasoning_tokens),
    primary: unlimited ? { unlimited: true, label: 'Unlimited', remainingPercent: 100, usedPercent: 0 } :
      { used, total, remaining, currency, windowLabel: period, usedPercent, remainingPercent: total > 0 && remaining != null ? Math.min(100, Math.round(remaining / total * 100)) : null } };
}

export async function fetchStepCodeQuota({ local, settings = {}, forceRefresh = false, cache = defaultCache, privacy = new PrivacyFilter(), ...options } = {}) {
  local ??= readLocalCatalog({ ...options, privacy });
  const conf = local.providerConfig;
  const policy = costPolicy(local, settings);
  const result = (quotaStatus, extra = {}) => ({ available: quotaStatus === 'ok', quotaStatus, provider: conf.provider,
    credentialStatus: conf.credentialStatus, credentialOrigin: conf.credentialOrigin, targetCostOrigin: policy.targetCostOrigin,
    crossOriginCost: policy.crossOriginCost, crossOriginConsentRequired: policy.crossOriginConsentRequired,
    balance: null, currency: null, period: null, pools: [], checkedAt: Date.now(), ...extra });
  if (policy.costApiUrlError) return result('error', { error: policy.costApiUrlError });
  if (!policy.resolvedCostUrl) return result('no_cost_endpoint');
  if (policy.crossOriginConsentRequired) return result('cross_origin_blocked');
  const secret = local.costApiKey ? (local.costAllowedOrigins.includes(policy.targetCostOrigin) ? local.costApiKey : '') : local.apiKey;
  if (!secret) return result('unbound_key');
  const url = new URL(policy.resolvedCostUrl);
  const key = createHash('sha256').update(JSON.stringify([url.href, conf.provider, secret])).digest('hex');
  if (cache.key === key && cache.pending) return cache.pending;
  if (cache.key === key && cache.value && Date.now() - cache.time < 30_000 && !forceRefresh) return cache.value;
  cache.key = key;
  const pending = (async () => {
    try {
      const res = await fetch(url, { headers: { Authorization: 'Bearer ' + secret, Accept: 'application/json' },
        redirect: 'error', signal: AbortSignal.timeout(8000) });
      if (!res.ok) {
        await res.body?.cancel();
        return res.status === 404 ? result('no_cost_endpoint') : result('error', { error: '费用接口返回 HTTP ' + res.status });
      }
      const payload = await readJsonLimited(res);
      if (Number(payload.code) !== 200) return result('error', { error: '费用接口未返回成功状态。' });
      const data = payload.data;
      privacy.collect(data);
      const pools = Array.isArray(data?.budget_pool_usages) ? data.budget_pool_usages.map(budget) : [];
      const summary = [...(data?.usage_summary ? [budget(data.usage_summary)] : []), ...pools]
        .find((entry) => entry.unlimited || entry.balance != null);
      if (!summary) return result('error', { pools, error: '费用接口缺少可用余额。' });
      return privacy.clean(result('ok', { ...summary, poolName: summary.poolName || pools[0]?.poolName || null, pools }));
    } catch { return result('error', { error: '额度接口未响应或返回格式无效。' }); }
  })();
  cache.pending = pending;
  const value = await pending;
  if (cache.pending === pending) Object.assign(cache, { value, time: value.checkedAt, pending: null });
  return value;
}
