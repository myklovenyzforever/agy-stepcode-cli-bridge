import { createHash } from 'node:crypto';
import { endpoint, PrivacyFilter, readLocalCatalog } from './stepcode-config.mjs';

const defaultCache = {};
const numeric = (value, fallback = 0) => Number.isFinite(Number(value)) ? Number(value) : fallback;
const count = (value) => ['number', 'string'].includes(typeof value) && Number.isFinite(Number(value)) ? value : null;

function formatQuota(data) {
  const pool = data?.budget_pool_usages?.[0];
  const summary = data?.usage_summary || pool;
  if (!summary) return { available: false };
  const used = numeric(summary.used);
  const common = {
    available: true, unlimited: Boolean(summary.unlimited), used,
    currency: String(summary.cost_currency || 'CNY'),
    totalCalls: count(summary.total_calls), totalTokens: count(summary.total_tokens),
    poolName: typeof pool?.pool_name === 'string' ? pool.pool_name : null,
  };
  if (summary.unlimited) return { ...common, primary: { unlimited: true, remainingPercent: 100, usedPercent: 0, label: 'Unlimited' } };
  const total = numeric(summary.total);
  if (total <= 0) return { available: false };
  const remaining = Math.max(0, Number((total - used).toFixed(4)));
  const usedPercent = Math.min(100, Math.round(used / total * 100));
  const remainingPercent = Math.max(0, Math.min(100, Math.round(remaining / total * 100)));
  const periodKey = String(summary.period_key || 'total');
  return {
    ...common, total, remaining, periodKey,
    reasoningTokens: count(summary.reasoning_tokens), cacheReadTokens: count(summary.cache_read_tokens),
    primary: { usedPercent, remainingPercent, used, total, remaining, currency: common.currency, windowLabel: periodKey },
  };
}

export async function fetchStepCodeQuota({
  local, settings = {}, forceRefresh = false, cache = defaultCache, privacy = new PrivacyFilter(), ...options
} = {}) {
  local ??= readLocalCatalog({ ...options, privacy });
  let url;
  try {
    url = settings.costApiUrl ? new URL(endpoint(settings.costApiUrl)) : new URL('/desk/v2/open/cost', new URL(endpoint(local.baseUrl)).origin);
  } catch { return { available: false }; }
  if (!local.apiKey) return { available: false };
  const key = createHash('sha256').update(JSON.stringify([url.href, local.providerConfig.provider, local.apiKey])).digest('hex');
  if (key === cache.key && cache.pending) return cache.pending;
  if (key === cache.key && cache.value && Date.now() - cache.time < 30_000 && !forceRefresh) return cache.value;
  cache.key = key;
  const pending = (async () => {
    try {
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${local.apiKey}`, Accept: 'application/json' },
        redirect: 'error', signal: AbortSignal.timeout(8_000),
      });
      if (res.status === 404 && !settings.costApiUrl && url.hostname.endsWith('stepfun.com')) return { available: false };
      if (!res.ok) return { available: false, error: `额度接口返回 HTTP ${res.status}` };
      const json = await res.json();
      privacy.collect(json.data);
      if (Number(json.code) !== 200) return { available: false, error: '额度接口未返回成功状态。' };
      return privacy.clean(formatQuota(json.data));
    } catch { return { available: false, error: '额度接口未响应或返回格式无效。' }; }
  })();
  cache.pending = pending;
  const value = await pending;
  if (cache.pending === pending) Object.assign(cache, { time: Date.now(), value, pending: null });
  return value;
}
