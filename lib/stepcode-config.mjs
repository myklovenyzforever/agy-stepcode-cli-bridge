import { readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { REASONING_EFFORTS, resolveStepCodeHomeDir, writeTextAtomicSync } from './paths.mjs';

const FALLBACK_LEVELS = ['off', 'low', 'medium', 'high', 'xhigh', 'max'];
const TOML_KEYS = ['defaultProvider', 'defaultModel', 'defaultThinkingLevel', 'permissionPreset', 'approvalMode'];
const PRIVATE_FIELD = /^(?:api[_-]?key|authorization|key|username|email|access[_-]?token|refresh[_-]?token)$/i;

export class PrivacyFilter {
  #values = new Set();

  remember(value) {
    if (typeof value === 'string' && value) this.#values.add(value);
  }

  collect(obj) {
    if (!obj || typeof obj !== 'object') return;
    for (const [key, value] of Object.entries(obj)) {
      if (PRIVATE_FIELD.test(key)) this.remember(value);
      else if (typeof value === 'object') this.collect(value);
    }
  }

  text(value) {
    let result = String(value);
    for (const secret of this.#values) {
      if (result.includes(secret)) result = result.replaceAll(secret, '••••');
    }
    return result.replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '••••');
  }

  clean(value) {
    if (typeof value === 'string') return this.text(value);
    if (Array.isArray(value)) return value.map((item) => this.clean(item));
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value)
      .filter(([field]) => !PRIVATE_FIELD.test(field))
      .map(([field, item]) => [this.text(field), this.clean(item)]));
  }
}

function readText(file, fallback = '') {
  try { return readFileSync(file, 'utf8').replace(/^\uFEFF/, ''); }
  catch (err) { if (err.code === 'ENOENT') return fallback; throw err; }
}

function readObject(file, strict = false) {
  try {
    const value = JSON.parse(readText(file, '{}'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch (err) {
    if (err.code && err.code !== 'ENOENT') throw err;
  }
  if (strict) throw new Error('StepCode 配置文件格式无效，请先修复 JSON。');
  return {};
}

// Edit only root scalars. Preserve tables, unrelated settings, comments and newline style.
function rootLayout(lines) {
  const statements = [];
  let quote = '', depth = 0;
  for (const [index, line] of lines.entries()) {
    if (!quote && !depth) {
      if (/^\s*\[/.test(line)) return { statements, boundary: index };
      statements.push(index);
    }
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (quote) {
        if (quote[0] === '"' && ch === '\\') { i++; continue; }
        if (line.startsWith(quote, i)) { i += quote.length - 1; quote = ''; }
      } else if (ch === '#') break;
      else if (ch === '"' || ch === "'") {
        quote = line.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
        i += quote.length - 1;
      } else if (ch === '[' || ch === '{') depth++;
      else if (ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
    }
  }
  return { statements, boundary: lines.length };
}

const scalarPattern = /^(\s*)("[A-Za-z_]\w*"|'[A-Za-z_]\w*'|[A-Za-z_]\w*)(\s*=\s*)("(?:\\.|[^"\\])*"|'[^']*'|[^#\s]+)(\s*(?:#.*)?)$/;
function decodeScalar(raw) {
  if (raw.startsWith('"')) return JSON.parse(raw);
  return raw.startsWith("'") ? raw.slice(1, -1) : raw;
}

export function readConfigDefaults(home) {
  const lines = readText(join(home, 'config.toml')).split(/\r?\n/);
  const config = { defaultProvider: 'stepfun', defaultModel: 'step-5', defaultThinkingLevel: 'max', permissionPreset: null, approvalMode: null };
  for (const index of rootLayout(lines).statements) {
    const m = lines[index].match(scalarPattern);
    const key = m && decodeScalar(m[2]);
    if (TOML_KEYS.includes(key)) {
      try { config[key] = decodeScalar(m[4]); } catch { }
    }
  }
  return config;
}

function editDefaults(original, edits) {
  const newline = original.includes('\r\n') ? '\r\n' : '\n';
  const lines = original ? original.split(/\r?\n/) : [];
  const pending = new Map(Object.entries(edits).filter(([k,v]) => TOML_KEYS.includes(k) && v != null));
  const { statements, boundary } = rootLayout(lines);
  for (const i of statements) {
    const m = lines[i].match(scalarPattern);
    const key = m && decodeScalar(m[2]);
    if (pending.has(key)) {
      lines[i] = m[1] + m[2] + m[3] + JSON.stringify(pending.get(key)) + m[5];
      pending.delete(key);
    } else if (!m && pending.has(lines[i].match(/^\s*["']?(\w+)["']?\s*=/)?.[1])) {
      throw new Error('config.toml 的目标默认项需要使用单行标量值。');
    }
  }
  lines.splice(boundary, 0, ...Array.from(pending, ([k, v]) => `${k} = ${JSON.stringify(v)}`));
  return lines.join(newline).replace(/(?:\r?\n)+$/, '') + newline;
}

export function writeConfigDefaults(home, edits) {
  const file = join(home, 'config.toml');
  writeTextAtomicSync(file, editDefaults(readText(file), edits));
}

export function modelRef(value, provider = 'stepfun') {
  const name = String(value || 'step-5').trim();
  const slash = name.indexOf('/');
  return slash > 0 ? { provider: name.slice(0, slash), id: name.slice(slash + 1) } : { provider, id: name };
}

export function normalizeModel(entry, fallbackProvider, config = {}) {
  const raw = typeof entry === 'string' ? { id: entry } : entry;
  if (!raw || typeof raw.id !== 'string' || !raw.id.trim()) return null;
  const { provider, id } = modelRef(raw.id, raw.provider || fallbackProvider || 'stepfun');
  const map = raw.thinkingLevelMap;
  let levels = raw.reasoning === false ? ['off'] : FALLBACK_LEVELS;
  if (raw.reasoning !== false && map && typeof map === 'object') {
    levels = REASONING_EFFORTS.filter((level) => map[level] != null);
    if (!levels.length) levels = FALLBACK_LEVELS.filter((level) => map[level] !== null && !['xhigh', 'max'].includes(level));
  }
  if (!levels.length) levels = ['off'];
  const target = modelRef(config.defaultModel, config.defaultProvider);
  const isDefault = provider === target.provider && id === target.id;
  const preferred = isDefault ? config.defaultThinkingLevel : raw.defaultReasoningEffort;
  return {
    id, provider, fullId: `${provider}/${id}`, displayName: String(raw.name || raw.displayName || id),
    contextWindow: Number(raw.contextWindow) || null, maxTokens: Number(raw.maxTokens) || null,
    inputModalities: (Array.isArray(raw.input) ? raw.input : ['text']).filter((v) => typeof v === 'string'),
    defaultReasoningEffort: levels.includes(preferred) ? preferred : levels.at(-1),
    supportedReasoningEfforts: [...levels], defaultModel: isDefault, isDefault,
  };
}

function resolveKey(raw, env) {
  if (typeof raw !== 'string' || raw.startsWith('!')) return '';
  let missing = false;
  const value = raw.replace(/\$\$|\$!|\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g, (match, a, b) => {
    if (match === '$$') return '$';
    if (match === '$!') return '!';
    if (!env[a || b]) missing = true;
    return env[a || b] || '';
  });
  return missing ? '' : value.trim();
}

export function endpoint(value, { required = false } = {}) {
  const raw = String(value ?? '').trim();
  if (!raw && !required) return '';
  try {
    const url = new URL(raw);
    const sensitive = [...url.searchParams.keys()].some((k) => PRIVATE_FIELD.test(k) || /^(token|secret|password)$/i.test(k));
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.hash && !sensitive) return raw;
  } catch { }
  throw new Error('请输入有效的 HTTP(S) 端点地址，凭据请填在密钥字段。');
}

export function normalizeBaseUrl(raw) {
  const value = String(raw ?? '').trim();
  if (!value) return '';
  const url = new URL(endpoint(value, { required: true }));
  let pathname = url.pathname.replace(/\/+$/, '');
  while (/\/(?:chat\/completions|responses|models)$/i.test(pathname)) {
    pathname = pathname.replace(/\/(?:chat\/completions|responses|models)$/i, '').replace(/\/+$/, '');
  }
  return `${url.origin}${pathname}${url.search}`;
}

function resolvedModelsUrl(baseUrl) {
  const url = new URL(baseUrl);
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/models`;
  return url.toString();
}

function resolvedCostUrl(baseUrl) {
  return new URL('/desk/v2/open/cost', new URL(baseUrl).origin).toString();
}

function displayUrl(raw) {
  try { return normalizeBaseUrl(raw); } catch { return ''; }
}

export function readLocalCatalog({ home = resolveStepCodeHomeDir(), env = process.env, privacy = new PrivacyFilter() } = {}) {
  const config = readConfigDefaults(home);
  const modelsDoc = readObject(join(home, 'models.json'));
  const auth = readObject(join(home, 'auth.json'));
  privacy.collect(auth);
  privacy.collect(modelsDoc);
  privacy.remember(env.STEP_API_KEY);
  const providers = modelsDoc.providers || {};
  const selected = modelRef(config.defaultModel, config.defaultProvider);
  for (const source of Object.values(providers)) privacy.remember(resolveKey(source?.apiKey, env));
  function credentials(provider, modelId) {
    const p = Object.hasOwn(providers, provider) ? providers[provider] : {};
    const authKey = typeof auth[provider]?.key === 'string' ? auth[provider].key.trim() : '';
    const apiKey = resolveKey(p?.apiKey, env) || authKey || env.STEP_API_KEY || '';
    privacy.remember(apiKey);
    const rawBaseUrl = String(p?.baseUrl || (provider === 'stepfun' ? 'https://api.stepfun.com/v1' : ''));
    const baseUrl = displayUrl(rawBaseUrl);
    let resolvedModels = '';
    let resolvedCost = '';
    try { resolvedModels = resolvedModelsUrl(baseUrl); } catch {}
    try { resolvedCost = resolvedCostUrl(baseUrl); } catch {}
    const providerConfig = {
      provider, modelId, baseUrl, api: String(p?.api || ''), name: String(p?.name || provider),
      baseUrlError: rawBaseUrl && !baseUrl ? 'API 地址无效，请检查端点设置。' : null,
      hasApiKey: Boolean(apiKey), maskedApiKey: !apiKey ? '' : apiKey.length < 13 ? '••••' : `${apiKey.slice(0, 6)}...${apiKey.slice(-4)}`,
      resolvedModelsUrl: resolvedModels, resolvedCostUrl: resolvedCost, crossOriginCost: false,
    };
    return { providerConfig, baseUrl, apiKey };
  }
  const models = new Map();
  for (const [provider, record] of Object.entries(providers)) {
    const overrides = record?.modelOverrides || {};
    for (const raw of [...Object.keys(overrides), ...(Array.isArray(record?.models) ? record.models : [])]) {
      const item = typeof raw === 'string' ? { id: raw } : raw;
      const m = normalizeModel({ ...item, ...overrides[item?.id] }, provider, config);
      if (m) models.set(m.fullId, m);
    }
  }
  const configuredIds = new Set(models.keys());
  const fallback = normalizeModel(selected, selected.provider, config);
  if (!models.has(fallback.fullId)) models.set(fallback.fullId, fallback);
  return { config, configuredIds, models: [...models.values()], credentials, ...credentials(selected.provider, selected.id) };
}

function configName(value, label) {
  if (typeof value !== 'string' || !/^[\w][\w.:-]*(?:\/[\w.:-]+)*$/.test(value) || ['__proto__','constructor','prototype'].includes(value)) {
    throw new Error(`无效的 ${label}`);
  }
  return value;
}

export function updateProviderConfig(input, { home = resolveStepCodeHomeDir(), onCommit } = {}) {
  const config = readConfigDefaults(home);
  const current = modelRef(config.defaultModel, config.defaultProvider);
  const model = modelRef(configName(input.modelId || current.id, 'modelId'), input.provider || current.provider);
  const provider = configName(input.provider ?? model.provider, 'provider');
  if (provider.includes('/')) throw new Error('无效的 provider');
  if (model.provider !== provider) throw new Error('模型前缀与 provider 不一致');
  const costApiUrl = input.costApiUrl === undefined ? undefined : endpoint(input.costApiUrl);
  const modelsFile = join(home, 'models.json');
  const authFile = join(home, 'auth.json');
  const models = readObject(modelsFile, true);
  models.providers ??= {};
  if (typeof models.providers !== 'object' || Array.isArray(models.providers)) throw new Error('models.providers 必须为对象。');
  const existing = Object.hasOwn(models.providers, provider) ? models.providers[provider] : {};
  if (!existing || typeof existing !== 'object' || Array.isArray(existing)) throw new Error('provider 条目格式无效。');
  const record = { ...existing };
  if (input.baseUrl !== undefined) record.baseUrl = normalizeBaseUrl(input.baseUrl);
  else if (record.baseUrl) record.baseUrl = normalizeBaseUrl(record.baseUrl);
  if (!record.baseUrl && provider !== 'stepfun') throw new Error('自定义 provider 需要 baseUrl。');
  record.api ||= 'openai-completions';
  record.name ||= provider;
  const entries = record.models ?? [];
  if (!Array.isArray(entries)) throw new Error('provider.models 必须为数组。');
  const matches = (v) => modelRef(typeof v === 'string' ? v : v?.id, provider).id === model.id;
  if (!entries.some(matches)) {
    const entry = { id: model.id, name: model.id };
    if (model.id === 'step-5') Object.assign(entry, { reasoning: true, thinkingLevelMap: Object.fromEntries(FALLBACK_LEVELS.map((l) => [l,l])) });
    entries.push(entry);
  }
  record.models = entries;
  const key = String(input.apiKey ?? '').trim();
  if (key) record.apiKey = key;
  models.providers[provider] = record;
  const writes = [[modelsFile, JSON.stringify(models, null, 2) + '\n']];
  if (key) {
    const auth = readObject(authFile, true);
    auth[provider] = { ...auth[provider], type: 'api_key', key };
    writes.push([authFile, JSON.stringify(auth, null, 2) + '\n']);
  }
  if (input.setAsDefault !== false && (input.provider || input.modelId || input.defaultThinkingLevel)) {
    const file = join(home, 'config.toml');
    const levels = normalizeModel(entries.find(matches), provider)?.supportedReasoningEfforts || FALLBACK_LEVELS;
    const requested = input.defaultThinkingLevel || (model.id === 'step-5' ? 'max' : config.defaultThinkingLevel);
    writes.push([file, editDefaults(readText(file), { defaultProvider: provider, defaultModel: model.id, defaultThinkingLevel: levels.includes(requested) ? requested : levels.at(-1) })]);
  }
  // Keep old secrets in memory only. Roll back earlier replacements if a later rename fails.
  const original = writes.map(([file]) => readText(file, null));
  const saved = { provider, modelId: model.id, costApiUrl };
  let written = 0;
  try {
    for (const [file, value] of writes) { writeTextAtomicSync(file, value); written++; }
    onCommit?.(saved);
  } catch (err) {
    for (let i = written - 1; i >= 0; i--) {
      if (original[i] === null) unlinkSync(writes[i][0]);
      else writeTextAtomicSync(writes[i][0], original[i]);
    }
    throw err;
  }
  return saved;
}
