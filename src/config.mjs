import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isLoopbackHost, normalizeBaseUrl } from './wire.mjs';

export const DEFAULT_LISTEN = '127.0.0.1:18425';
export const DEFAULT_UPSTREAM_CLOUD_ENDPOINT = 'https://daily-cloudcode-pa.googleapis.com';
export const VALID_PROTOCOLS = new Set(['responses', 'chat', 'anthropic', 'gemini']);
export const VALID_ROLES = new Set(['orchestrator', 'executor']);
export const VALID_AUTH_MODES = new Set(['auto', 'bearer', 'x-api-key', 'x-goog-api-key']);
export const MODEL_PREFIX = 'agy-ext-';

const MODEL_ID_RE = /^[a-z0-9._-]{1,64}$/;
const EFFORT_RE = /^[a-z0-9_-]{1,32}$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const FORBIDDEN_CUSTOM_HEADERS = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'upgrade',
  'te',
  'trailer',
  'proxy-authorization',
  'proxy-authenticate',
  'proxy-connection',
]);

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

export function defaultConfigPath(env = process.env) {
  if (env.AGY_BRIDGE_CONFIG) return path.resolve(env.AGY_BRIDGE_CONFIG);
  const configBase = env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(configBase, 'antigravity-bridge', 'config.json');
}

export function defaultDataDir(env = process.env) {
  if (env.AGY_BRIDGE_DATA_DIR) return path.resolve(env.AGY_BRIDGE_DATA_DIR);
  const dataBase = env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.join(dataBase, 'antigravity-bridge');
}

export function titleCase(text) {
  if (!text) return '';
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function parseListenAddress(raw = DEFAULT_LISTEN) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new ConfigError('listen must be a non-empty "host:port" loopback address');
  }
  const trimmed = raw.trim();
  let host;
  let portText;
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx < 0 || trimmed[closeIdx + 1] !== ':') {
      throw new ConfigError('listen must be a valid IPv6 "[::1]:port" loopback address');
    }
    host = trimmed.slice(1, closeIdx);
    portText = trimmed.slice(closeIdx + 2);
  } else {
    const colonIdx = trimmed.lastIndexOf(':');
    if (colonIdx <= 0 || trimmed.indexOf(':') !== colonIdx) {
      throw new ConfigError('listen must be a valid "host:port" loopback address');
    }
    host = trimmed.slice(0, colonIdx);
    portText = trimmed.slice(colonIdx + 1);
  }
  if (!isLoopbackHost(host)) {
    throw new ConfigError(
      'listen host is not a loopback address; only 127.0.0.0/8, localhost, or [::1] is permitted'
    );
  }
  if (!/^\d+$/.test(portText)) {
    throw new ConfigError('listen port must be a valid integer between 0 and 65535');
  }
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new ConfigError('listen port must be between 0 and 65535');
  }
  const formattedHost = host.includes(':') ? `[${host}]` : host;
  return {
    raw: trimmed,
    host,
    port,
    url: `http://${formattedHost}:${port}`,
  };
}

function validateUpstreamCloudEndpoint(raw) {
  const value = raw === undefined ? DEFAULT_UPSTREAM_CLOUD_ENDPOINT : raw;
  if (typeof value !== 'string' || !value.trim()) {
    throw new ConfigError('upstreamCloudEndpoint must be a non-empty URL origin');
  }
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    throw new ConfigError('upstreamCloudEndpoint must be a valid URL origin');
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHost(url.hostname))) {
    throw new ConfigError('upstreamCloudEndpoint must use HTTPS or loopback HTTP');
  }
  if (url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
    throw new ConfigError('upstreamCloudEndpoint must be a bare origin without path, query, fragment, or credentials');
  }
  return url.origin;
}

function validateUpstreamProxy(raw) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string') {
    throw new ConfigError('upstreamProxy must be a string when specified');
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed === 'direct' || trimmed === 'none') return trimmed;
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    throw new ConfigError('upstreamProxy must be a valid http: or https: URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ConfigError('upstreamProxy must use http: or https:');
  }
  return trimmed;
}

function validateHeaders(rawHeaders, providerName) {
  if (rawHeaders === undefined) return {};
  if (!rawHeaders || typeof rawHeaders !== 'object' || Array.isArray(rawHeaders)) {
    throw new ConfigError(`providers.${providerName}.headers must be a plain object`);
  }
  const out = {};
  for (const [name, value] of Object.entries(rawHeaders)) {
    if (!HEADER_NAME_RE.test(name)) {
      throw new ConfigError(`providers.${providerName}.headers has an invalid header name`);
    }
    const lower = name.toLowerCase();
    if (FORBIDDEN_CUSTOM_HEADERS.has(lower)) {
      throw new ConfigError(`providers.${providerName}.headers cannot override hop-by-hop/framing header "${name}"`);
    }
    if (typeof value !== 'string') {
      throw new ConfigError(`providers.${providerName}.headers.${name} must be a string`);
    }
    if (/[\r\n\0]/.test(value)) {
      throw new ConfigError(`providers.${providerName}.headers.${name} contains forbidden control characters`);
    }
    out[name] = value;
  }
  return out;
}

function validateProvider(name, raw) {
  if (!name || typeof name !== 'string' || !name.trim()) {
    throw new ConfigError('Provider key must be a non-empty string');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ConfigError(`providers.${name} must be a plain object`);
  }
  if (typeof raw.baseUrl !== 'string' || !raw.baseUrl.trim()) {
    throw new ConfigError(`providers.${name}.baseUrl is required`);
  }
  let baseUrl;
  try {
    baseUrl = normalizeBaseUrl(raw.baseUrl.trim());
  } catch (err) {
    throw new ConfigError(`providers.${name}.baseUrl: ${err.message}`);
  }

  let apiKey;
  if (raw.apiKey !== undefined && raw.apiKey !== null && raw.apiKey !== '') {
    if (typeof raw.apiKey !== 'string') {
      throw new ConfigError(`providers.${name}.apiKey must be a string`);
    }
    if (/[\r\n\0]/.test(raw.apiKey)) {
      throw new ConfigError(`providers.${name}.apiKey contains forbidden control characters`);
    }
    if (raw.apiKey.startsWith('env:')) {
      const envName = raw.apiKey.slice(4);
      if (!ENV_NAME_RE.test(envName)) {
        throw new ConfigError(`providers.${name}.apiKey must reference a valid env:VAR_NAME`);
      }
    }
    apiKey = raw.apiKey;
  }

  const authMode = raw.authMode === undefined ? 'auto' : raw.authMode;
  if (typeof authMode !== 'string' || !VALID_AUTH_MODES.has(authMode)) {
    throw new ConfigError(
      `providers.${name}.authMode must be one of ${[...VALID_AUTH_MODES].join(', ')}`
    );
  }

  if (raw.promptStability !== undefined && typeof raw.promptStability !== 'boolean') {
    throw new ConfigError(`providers.${name}.promptStability must be a boolean`);
  }

  const headers = validateHeaders(raw.headers, name);

  return {
    name,
    baseUrl,
    apiKey,
    authMode,
    headers,
    ...(raw.promptStability !== undefined ? { promptStability: raw.promptStability } : {}),
  };
}

function validateThinkingBudgets(raw, ctx) {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ConfigError(`${ctx}.thinkingBudgets must be an object mapping effort -> non-negative integer`);
  }
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!EFFORT_RE.test(k)) {
      throw new ConfigError(`${ctx}.thinkingBudgets has an invalid effort key`);
    }
    if (!Number.isInteger(v) || v < 0) {
      throw new ConfigError(`${ctx}.thinkingBudgets.${k} must be a non-negative integer`);
    }
    out[k] = v;
  }
  return out;
}

function validateModel(raw, index, providers) {
  const ctx = `models[${index}]`;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ConfigError(`${ctx} must be an object`);
  }
  if (typeof raw.id !== 'string' || !MODEL_ID_RE.test(raw.id)) {
    throw new ConfigError(`${ctx}.id must match ${MODEL_ID_RE}`);
  }
  if (typeof raw.label !== 'string' || !raw.label.trim()) {
    throw new ConfigError(`${ctx}.label must be a non-empty string`);
  }
  const label = raw.label.trim();

  if (typeof raw.provider !== 'string' || !(raw.provider in providers)) {
    throw new ConfigError(`${ctx}.provider is not defined in providers`);
  }
  if (typeof raw.model !== 'string' || !raw.model.trim()) {
    throw new ConfigError(`${ctx}.model must be a non-empty string`);
  }
  if (typeof raw.protocol !== 'string' || !VALID_PROTOCOLS.has(raw.protocol)) {
    throw new ConfigError(`${ctx}.protocol must be one of ${[...VALID_PROTOCOLS].join(', ')}`);
  }
  if (!Number.isInteger(raw.contextTokens) || raw.contextTokens < 1024 || raw.contextTokens > 20_000_000) {
    throw new ConfigError(`${ctx}.contextTokens must be an integer between 1024 and 20000000`);
  }
  if (!Number.isInteger(raw.maxOutputTokens) || raw.maxOutputTokens < 1 || raw.maxOutputTokens >= raw.contextTokens) {
    throw new ConfigError(`${ctx}.maxOutputTokens must be a positive integer strictly less than contextTokens`);
  }
  if (raw.supportsImages !== undefined && typeof raw.supportsImages !== 'boolean') {
    throw new ConfigError(`${ctx}.supportsImages must be a boolean`);
  }

  let efforts = [];
  if (raw.efforts !== undefined) {
    if (!Array.isArray(raw.efforts)) {
      throw new ConfigError(`${ctx}.efforts must be an array of strings`);
    }
    const seenEfforts = new Set();
    for (const effort of raw.efforts) {
      if (typeof effort !== 'string' || !EFFORT_RE.test(effort)) {
        throw new ConfigError(`${ctx}.efforts contains an invalid effort value`);
      }
      if (seenEfforts.has(effort)) {
        throw new ConfigError(`${ctx}.efforts contains duplicate value "${effort}"`);
      }
      seenEfforts.add(effort);
      efforts.push(effort);
    }
  }

  let roles = ['orchestrator', 'executor'];
  if (raw.roles !== undefined) {
    if (!Array.isArray(raw.roles)) {
      throw new ConfigError(`${ctx}.roles must be an array`);
    }
    const seenRoles = new Set();
    roles = [];
    for (const role of raw.roles) {
      if (typeof role !== 'string' || !VALID_ROLES.has(role)) {
        throw new ConfigError(`${ctx}.roles contains an invalid role (expected orchestrator or executor)`);
      }
      if (!seenRoles.has(role)) {
        seenRoles.add(role);
        roles.push(role);
      }
    }
  }

  if (raw.parallelToolCalls !== undefined && typeof raw.parallelToolCalls !== 'boolean') {
    throw new ConfigError(`${ctx}.parallelToolCalls must be a boolean`);
  }
  if (raw.promptStability !== undefined && typeof raw.promptStability !== 'boolean') {
    throw new ConfigError(`${ctx}.promptStability must be a boolean`);
  }
  if (raw.sendReasoningHistory !== undefined && typeof raw.sendReasoningHistory !== 'boolean') {
    throw new ConfigError(`${ctx}.sendReasoningHistory must be a boolean`);
  }

  const provider = providers[raw.provider];
  const promptStability = raw.promptStability ?? provider.promptStability ?? (raw.protocol === 'responses');
  const sendReasoningHistory = raw.sendReasoningHistory ?? true;
  const thinkingBudgets = validateThinkingBudgets(raw.thinkingBudgets, ctx);

  return {
    id: raw.id,
    label,
    provider: raw.provider,
    model: raw.model.trim(),
    protocol: raw.protocol,
    contextTokens: raw.contextTokens,
    maxOutputTokens: raw.maxOutputTokens,
    supportsImages: Boolean(raw.supportsImages),
    efforts,
    roles,
    parallelToolCalls: Boolean(raw.parallelToolCalls),
    promptStability,
    sendReasoningHistory,
    ...(thinkingBudgets ? { thinkingBudgets } : {}),
  };
}

export function validateConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ConfigError('Configuration root must be a JSON object');
  }

  const listen = parseListenAddress(raw.listen ?? DEFAULT_LISTEN);
  const upstreamCloudEndpoint = validateUpstreamCloudEndpoint(raw.upstreamCloudEndpoint);
  const upstreamProxy = validateUpstreamProxy(raw.upstreamProxy);

  if (raw.diagnostics !== undefined && typeof raw.diagnostics !== 'boolean') {
    throw new ConfigError('diagnostics must be a boolean');
  }
  const diagnostics = raw.diagnostics ?? true;

  if (raw.enableOrchestratorSelection !== undefined && typeof raw.enableOrchestratorSelection !== 'boolean') {
    throw new ConfigError('enableOrchestratorSelection must be a boolean');
  }
  const enableOrchestratorSelection = raw.enableOrchestratorSelection ?? true;

  if (!raw.providers || typeof raw.providers !== 'object' || Array.isArray(raw.providers)) {
    throw new ConfigError('providers must be a JSON object');
  }
  const providers = {};
  for (const [name, pRaw] of Object.entries(raw.providers)) {
    providers[name] = validateProvider(name, pRaw);
  }

  if (!Array.isArray(raw.models)) {
    throw new ConfigError('models must be an array');
  }
  const models = [];
  const seenIds = new Set();
  const seenLabels = new Set();
  const seenVariantIds = new Set();
  const seenVariantLabels = new Set();

  for (let i = 0; i < raw.models.length; i += 1) {
    const model = validateModel(raw.models[i], i, providers);
    if (seenIds.has(model.id)) {
      throw new ConfigError(`Duplicate model id "${model.id}"`);
    }
    seenIds.add(model.id);

    if (seenLabels.has(model.label)) {
      throw new ConfigError(
        `Duplicate model label "${model.label}" (displayName must be globally unique across models)`
      );
    }
    seenLabels.add(model.label);

    const groupId = `${MODEL_PREFIX}${model.id}`;
    const variantPairs = model.efforts.length
      ? model.efforts.map((effort) => [
          `${groupId}-${effort}`,
          `${model.label} (${titleCase(effort)})`,
        ])
      : [[groupId, model.label]];

    for (const [vid, vlabel] of variantPairs) {
      if (seenVariantIds.has(vid)) {
        throw new ConfigError(`Expanded variant id collision: "${vid}"`);
      }
      seenVariantIds.add(vid);
      if (seenVariantLabels.has(vlabel)) {
        throw new ConfigError(`Expanded variant displayName collision: "${vlabel}"`);
      }
      seenVariantLabels.add(vlabel);
    }

    models.push(model);
  }

  return {
    listen,
    upstreamCloudEndpoint,
    upstreamProxy,
    diagnostics,
    enableOrchestratorSelection,
    providers,
    models,
  };
}

export function resolveApiKey(rawKey, env = process.env) {
  if (!rawKey) return '';
  let resolved = rawKey;
  if (rawKey.startsWith('env:')) {
    const varName = rawKey.slice(4);
    if (!ENV_NAME_RE.test(varName)) {
      throw new ConfigError('Invalid environment variable reference for apiKey (expected env:VAR_NAME)');
    }
    resolved = env[varName];
    if (!resolved) {
      throw new ConfigError(`Environment variable "${varName}" referenced by apiKey is not set`);
    }
    if (/[\r\n\0]/.test(resolved)) {
      throw new ConfigError(`Environment variable "${varName}" referenced by apiKey contains forbidden control characters`);
    }
    return resolved;
  }
  if (/[\r\n\0]/.test(resolved)) {
    throw new ConfigError('apiKey contains forbidden control characters');
  }
  return resolved;
}

export function loadConfigFile(filePath, { listenOverride } = {}) {
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new ConfigError(`Unable to read config file ${filePath}: ${err.code || 'read_error'}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    const loc = /\b(?:at position \d+|line \d+ column \d+)\b/i.exec(err.message || '')?.[0];
    throw new ConfigError(`Invalid JSON syntax in config file ${filePath}${loc ? ` (${loc})` : ''}`);
  }
  if (listenOverride) {
    parsed = { ...parsed, listen: listenOverride };
  }
  return validateConfig(parsed);
}

export class ConfigLoader {
  constructor(filePath, { listenOverride, logger = console } = {}) {
    this.filePath = path.resolve(filePath);
    this.listenOverride = listenOverride;
    this.logger = logger;
    this.current = null;
    this.lastStatKey = null;
  }

  load() {
    const st = fs.statSync(this.filePath);
    const config = loadConfigFile(this.filePath, { listenOverride: this.listenOverride });
    this.current = config;
    this.lastStatKey = `${st.ino}:${st.size}:${st.mtimeMs}`;
    return config;
  }

  /**
   * Reloads `config.json`. When `force` is true (e.g. on `/v1internal:fetchAvailableModels`),
   * always reads fresh from disk. On transient edit/syntax errors after initial load,
   * logs an error and retains the last valid config so active traffic is uninterrupted.
   */
  reload({ force = false } = {}) {
    try {
      const st = fs.statSync(this.filePath);
      const statKey = `${st.ino}:${st.size}:${st.mtimeMs}`;
      if (!force && this.current && statKey === this.lastStatKey) {
        return this.current;
      }
      const next = loadConfigFile(this.filePath, { listenOverride: this.listenOverride });
      this.current = next;
      this.lastStatKey = statKey;
      return next;
    } catch (err) {
      if (!this.current) throw err;
      this.logger?.error?.(
        `[antigravity-bridge] Failed to hot-reload ${this.filePath} (${err.message}); keeping previous valid configuration.`
      );
      return this.current;
    }
  }
}

export function buildSampleConfig() {
  return {
    listen: DEFAULT_LISTEN,
    upstreamCloudEndpoint: DEFAULT_UPSTREAM_CLOUD_ENDPOINT,
    diagnostics: true,
    enableOrchestratorSelection: true,
    providers: {
      magpie: {
        baseUrl: 'http://127.0.0.1:3425',
      },
      'openai-example': {
        baseUrl: 'https://api.example.com',
        apiKey: 'env:OPENAI_API_KEY',
        promptStability: true,
      },
      'anthropic-example': {
        baseUrl: 'https://anthropic.example.com',
        apiKey: 'env:ANTHROPIC_API_KEY',
        authMode: 'x-api-key',
      },
    },
    models: [
      {
        id: 'gpt-5.4',
        label: 'GPT-5.4 · Magpie',
        provider: 'magpie',
        model: 'gpt-5.4',
        protocol: 'responses',
        contextTokens: 922000,
        maxOutputTokens: 128000,
        supportsImages: true,
        efforts: ['low', 'medium', 'high'],
        roles: ['orchestrator', 'executor'],
        parallelToolCalls: false,
        promptStability: true,
      },
      {
        id: 'deepseek-chat',
        label: 'DeepSeek · Magpie',
        provider: 'magpie',
        model: 'deepseek-reasoner',
        protocol: 'chat',
        contextTokens: 128000,
        maxOutputTokens: 32768,
        supportsImages: false,
        efforts: [],
        roles: ['executor'],
        parallelToolCalls: false,
        sendReasoningHistory: true,
      },
      {
        id: 'claude-sonnet',
        label: 'Claude Sonnet · Magpie',
        provider: 'magpie',
        model: 'claude-sonnet-4-6',
        protocol: 'anthropic',
        contextTokens: 200000,
        maxOutputTokens: 32768,
        supportsImages: true,
        efforts: ['low', 'medium', 'high'],
        roles: ['orchestrator', 'executor'],
      },
      {
        id: 'gemini-vertex',
        label: 'Gemini · Magpie',
        provider: 'magpie',
        model: 'google-vertex/gemini-2.5-pro',
        protocol: 'gemini',
        contextTokens: 1048576,
        maxOutputTokens: 65536,
        supportsImages: true,
        efforts: ['low', 'high'],
        thinkingBudgets: { low: 4096, high: 24576 },
        roles: ['orchestrator', 'executor'],
      },
    ],
  };
}
