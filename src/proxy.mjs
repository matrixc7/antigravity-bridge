import { once } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { generateAnthropic } from './adapters/anthropic.mjs';
import { generateChat } from './adapters/chat.mjs';
import { generateGemini } from './adapters/gemini.mjs';
import { generateResponses } from './adapters/responses.mjs';
import { injectCatalogue, injectExperiments, resolveVariant, SlotTable } from './catalog.mjs';
import { MODEL_PREFIX, resolveApiKey } from './config.mjs';
import { Diagnostics, digest, prefixShape } from './diagnostics.mjs';
import { SignatureStore } from './signatures.mjs';
import { PromptStability } from './stability.mjs';
import { createConnectAgent, decodeContentBuffer, resolveProxyUrl } from './wire.mjs';

export const GENERATE_PATH = '/v1internal:streamGenerateContent';
export const CATALOGUE_PATH = '/v1internal:fetchAvailableModels';
export const EXPERIMENTS_PATH = '/v1internal:listExperiments';
export const HEALTH_PATH = '/_antigravity-bridge/health';

const MAX_BODY = 64 * 1024 * 1024;
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
]);

const ADAPTERS = {
  responses: generateResponses,
  chat: generateChat,
  anthropic: generateAnthropic,
  gemini: generateGemini,
};

export function getAdapter(protocol) {
  const fn = ADAPTERS[protocol];
  if (!fn) throw new Error(`Unsupported model protocol: ${protocol}`);
  return fn;
}

function forwardedHeaders(rawHeaders, dropped = []) {
  const dropSet = new Set(dropped.map((d) => d.toLowerCase()));
  const headers = [];
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i].toLowerCase();
    if (!HOP_BY_HOP.has(name) && !dropSet.has(name)) {
      headers.push(rawHeaders[i], rawHeaders[i + 1]);
    }
  }
  return headers;
}

function jsonBody(body, contentType, contentEncoding) {
  if (!body.length) return undefined;
  if (contentType && !/json/i.test(contentType)) return undefined;
  try {
    const decoded = contentEncoding ? decodeContentBuffer(body, contentEncoding) : body;
    return JSON.parse(decoded.toString('utf8'));
  } catch {
    return undefined;
  }
}

function modelOf(value) {
  const model = value?.model ?? value?.request?.model;
  return typeof model === 'string' ? model : undefined;
}

async function readBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) {
      throw new Error('Request body exceeds the proxy limit');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function writeJsonError(response, status, message, grpcStatus = 'FAILED_PRECONDITION') {
  if (response.headersSent) {
    response.destroy();
    return;
  }
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify({ error: { code: status, message, status: grpcStatus } }));
}

function rewriteJsonResponse(incoming, response, rewrite, label, logger) {
  const chunks = [];
  incoming.on('data', (chunk) => chunks.push(chunk));
  incoming.on('end', () => {
    const original = Buffer.concat(chunks);
    const headers = forwardedHeaders(incoming.rawHeaders, ['content-encoding', 'content-length']);
    let body;
    try {
      const decoded = decodeContentBuffer(original, incoming.headers['content-encoding']);
      const parsed = JSON.parse(decoded.toString('utf8'));
      body = Buffer.from(JSON.stringify(rewrite(parsed)), 'utf8');
    } catch (error) {
      logger?.error?.(`[antigravity-bridge] Failed to rewrite ${label}: ${error.message}`);
      response.writeHead(
        incoming.statusCode,
        incoming.statusMessage,
        forwardedHeaders(incoming.rawHeaders)
      );
      response.end(original);
      return;
    }
    response.writeHead(incoming.statusCode, incoming.statusMessage, [
      ...headers,
      'Content-Length',
      String(body.length),
    ]);
    response.end(body);
  });
}

class AgentPool {
  constructor({ tlsOptions } = {}) {
    this.tlsOptions = tlsOptions;
    this.agents = new Map();
  }

  forTarget(targetUrl, proxyUrl) {
    const isHttps = targetUrl.protocol === 'https:';
    const key = `${isHttps ? 'https' : 'http'}|${proxyUrl ? proxyUrl.href : 'direct'}`;
    if (this.agents.has(key)) return this.agents.get(key);

    let agent;
    if (isHttps && proxyUrl) {
      agent = createConnectAgent(proxyUrl, { keepAlive: true, tlsOptions: this.tlsOptions });
    } else if (isHttps) {
      agent = new https.Agent({
        keepAlive: true,
        ...(this.tlsOptions?.ca ? { ca: this.tlsOptions.ca } : {}),
        ...(this.tlsOptions?.rejectUnauthorized !== undefined
          ? { rejectUnauthorized: this.tlsOptions.rejectUnauthorized }
          : {}),
      });
    } else {
      agent = new http.Agent({ keepAlive: true });
    }
    this.agents.set(key, agent);
    return agent;
  }

  destroyAll() {
    for (const agent of this.agents.values()) {
      try { agent.destroy(); } catch {}
    }
    this.agents.clear();
  }
}

function forwardToCloud({ config, agentPool, diagnostics, env, logger }, request, response, body, model, rewrite, rewriteLabel) {
  const upstream = new URL(config.upstreamCloudEndpoint);
  const target = new URL(upstream.origin + request.url);
  if (target.origin !== upstream.origin) {
    writeJsonError(response, 400, 'Refused cross-origin request path', 'INVALID_ARGUMENT');
    return;
  }

  let proxyUrl;
  try {
    proxyUrl = resolveProxyUrl(target, { upstreamProxy: config.upstreamProxy, env });
  } catch (error) {
    diagnostics.record({ method: request.method, url: request.url, model, status: 'proxy-config-error' });
    writeJsonError(response, 502, `Invalid upstream proxy configuration: ${error.message}`, 'UNAVAILABLE');
    return;
  }

  const isHttps = target.protocol === 'https:';
  const useHttpProxy = !isHttps && Boolean(proxyUrl);
  const client = useHttpProxy
    ? proxyUrl.protocol === 'https:'
      ? https
      : http
    : isHttps
      ? https
      : http;

  const headers = ['Host', target.host, ...forwardedHeaders(request.rawHeaders, ['content-length'])];
  if (body.length > 0 || ['POST', 'PUT', 'PATCH'].includes(request.method)) {
    headers.push('Content-Length', String(body.length));
  }
  if (useHttpProxy && (proxyUrl.username || proxyUrl.password)) {
    const creds = `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`;
    headers.push('Proxy-Authorization', `Basic ${Buffer.from(creds).toString('base64')}`);
  }

  let recorded = false;
  const recordStatus = (status) => {
    if (recorded) return;
    recorded = true;
    diagnostics.record({ method: request.method, url: request.url, model, status });
  };

  const reqOpts = useHttpProxy
    ? {
        hostname: proxyUrl.hostname.replace(/^\[|\]$/g, ''),
        port: Number(proxyUrl.port || (proxyUrl.protocol === 'https:' ? 443 : 80)),
        path: target.href,
        method: request.method,
        headers,
        agent: false,
      }
    : {
        method: request.method,
        agent: agentPool.forTarget(target, proxyUrl),
        headers,
      };

  const outgoing = useHttpProxy
    ? client.request(reqOpts, onIncoming)
    : client.request(target, reqOpts, onIncoming);

  function onIncoming(incoming) {
    recordStatus(incoming.statusCode);
    incoming.on('error', () => response.destroy());
    if (rewrite && incoming.statusCode === 200) {
      rewriteJsonResponse(incoming, response, rewrite, rewriteLabel, logger);
      return;
    }
    response.writeHead(
      incoming.statusCode,
      incoming.statusMessage,
      forwardedHeaders(incoming.rawHeaders)
    );
    incoming.pipe(response);
  }

  response.on('close', () => {
    if (!response.writableFinished) outgoing.destroy();
  });
  outgoing.on('error', (error) => {
    recordStatus('upstream-error');
    if (response.headersSent) {
      response.destroy();
      return;
    }
    writeJsonError(
      response,
      502,
      `Cloud endpoint unreachable: ${error.code || error.message}`,
      'UNAVAILABLE'
    );
  });
  outgoing.end(body);
}

/**
 * Starts the local loopback bridge proxy server.
 *
 * Accepts either a `configLoader` (for live hot-reload of `config.json`) or a
 * static validated `config` object (handy in unit/integration tests).
 */
export async function startBridgeServer({
  configLoader,
  config: staticConfig,
  dataDir,
  slotTable,
  signatures,
  stability,
  diagnostics,
  env = process.env,
  fetch: customFetch,
  tlsOptions,
  retryDelay,
  logger = console,
}) {
  const getConfig = ({ force = false } = {}) => {
    if (configLoader) return configLoader.reload({ force });
    return staticConfig;
  };

  const initialConfig = configLoader ? configLoader.load() : staticConfig;
  if (!initialConfig) throw new Error('Bridge server requires config or configLoader');

  const slots = slotTable || new SlotTable(dataDir ? path.join(dataDir, 'slots.json') : null, { logger });
  const sigStore =
    signatures || new SignatureStore(dataDir ? path.join(dataDir, 'signatures.json') : null, { logger });
  const promptStability =
    stability || new PromptStability(dataDir ? path.join(dataDir, 'tool-catalog.json') : null, { logger });
  const diag =
    diagnostics || new Diagnostics(dataDir, { enabled: initialConfig.diagnostics, logger });

  const agentPool = new AgentPool({ tlsOptions });

  async function handleExternalGeneration(config, variant, envelope, response) {
    const startMs = Date.now();
    const { modelConfig, effort } = variant;
    const provider = config.providers[modelConfig.provider];
    const controller = new AbortController();
    response.on('close', () => {
      if (!response.writableFinished) controller.abort();
    });

    let apiKey;
    try {
      apiKey = resolveApiKey(provider.apiKey, env);
    } catch (error) {
      writeJsonError(response, 400, error.message);
      diag.record({ method: 'POST', url: '/bridge-external' + GENERATE_PATH, model: variant.id, status: 400 });
      return;
    }

    const scope = `${modelConfig.protocol}:${modelConfig.provider}:${modelConfig.model}`;
    const original = structuredClone(envelope.request || {});
    sigStore.reveal(original.contents, scope, {
      replaceForeignWithPlaceholder: modelConfig.protocol === 'gemini',
    });

    const cacheKey = `agy-bridge-${digest(modelConfig.provider, modelConfig.model)}`;
    const sessionKey = original.sessionId
      ? `agy-bridge-${digest(modelConfig.provider, modelConfig.model, original.sessionId)}`
      : undefined;

    let effectiveRequest = original;
    let cache = { key: cacheKey, session: sessionKey };
    if (modelConfig.protocol === 'responses' && modelConfig.promptStability) {
      const stable = promptStability.apply(`${modelConfig.provider}:${modelConfig.model}`, original);
      effectiveRequest = stable.request;
      cache = {
        key: cacheKey,
        session: sessionKey,
        allowedTools: stable.allowedTools,
        systemUpdate: stable.systemUpdate,
      };
    }

    const shape = prefixShape(effectiveRequest);
    const userTurns = (effectiveRequest.contents || []).filter(
      (content) =>
        content.role === 'user' && (content.parts || []).some((part) => typeof part.text === 'string')
    ).length;

    diag.outline('/bridge-external' + GENERATE_PATH, original.contents);

    let lastUsage;
    let outcome = {};
    let finalStatus = 400;
    let turnThoughtText = '';
    let turnAssistantText = '';
    const adapter = getAdapter(modelConfig.protocol);
    try {
      outcome = await adapter({
        provider,
        apiKey,
        modelConfig,
        request: effectiveRequest,
        reasoningEffort: effort,
        cache,
        signal: controller.signal,
        upstreamProxy: config.upstreamProxy,
        env,
        fetch: customFetch,
        tlsOptions,
        retryDelay,
        logger,
        onChunk: async (chunk) => {
          if (chunk.usageMetadata) lastUsage = chunk.usageMetadata;
          for (const candidate of chunk.candidates || []) {
            const parts = candidate.content?.parts || [];
            for (const part of parts) {
              if (part.thought && typeof part.text === 'string' && part.text) {
                turnThoughtText += part.text;
              } else if (!part.thought && !part.functionCall && typeof part.text === 'string' && part.text) {
                turnAssistantText += part.text;
              }
            }
            sigStore.conceal(parts, scope, { turnThoughtText, turnAssistantText });
          }
          if (!response.headersSent) {
            response.writeHead(200, {
              'content-type': 'text/event-stream; charset=utf-8',
              'cache-control': 'no-cache',
            });
          }
          const line = `data: ${JSON.stringify({ response: chunk })}\r\n\r\n`;
          if (!response.write(line)) {
            await once(response, 'drain', { signal: controller.signal });
          }
        },
      });
      response.end();
      finalStatus = 200;
    } catch (error) {
      if (controller.signal.aborted) {
        finalStatus = 'aborted';
        return;
      }
      // Non-retryable 400 keeps language_server from repeating a potentially billed request.
      if (response.headersSent) {
        finalStatus = 'stream-error';
        response.destroy(error);
      } else {
        finalStatus = 400;
        writeJsonError(
          response,
          400,
          `External model ${modelConfig.label} (${modelConfig.protocol}) failed: ${error.message}`
        );
      }
    } finally {
      diag.externalCall('/bridge-external' + GENERATE_PATH, {
        model: variant.id,
        protocol: modelConfig.protocol,
        provider: modelConfig.provider,
        usage: lastUsage,
        session: original.sessionId ? digest(original.sessionId).slice(0, 8) : null,
        requestType: envelope.requestType || null,
        userTurns,
        shape,
        systemUpdate: Boolean(cache.systemUpdate),
        cacheWriteTokens: outcome?.cacheWriteTokens ?? 0,
        latencyMs: Date.now() - startMs,
        status: finalStatus,
      });
      diag.record({
        method: 'POST',
        url: '/bridge-external' + GENERATE_PATH,
        model: variant.id,
        status: finalStatus,
      });
    }
  }

  let listenUrl = initialConfig.listen.url;

  const server = http.createServer(async (request, response) => {
    try {
      if (!request.url || !request.url.startsWith('/') || request.url.startsWith('//')) {
        writeJsonError(response, 400, 'Only origin-form paths are accepted', 'INVALID_ARGUMENT');
        return;
      }
      let pathname;
      try {
        pathname = new URL(request.url, 'http://localhost').pathname;
      } catch {
        writeJsonError(response, 400, 'Malformed request URL', 'INVALID_ARGUMENT');
        return;
      }

      if (request.method === 'GET' && pathname === HEALTH_PATH) {
        const cfg = getConfig({ force: false });
        const body = Buffer.from(
          JSON.stringify({
            ok: true,
            listen: listenUrl,
            upstreamCloudEndpoint: cfg.upstreamCloudEndpoint,
            modelsCount: cfg.models.length,
            protocols: [...new Set(cfg.models.map((m) => m.protocol))],
          }),
          'utf8'
        );
        response.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'content-length': String(body.length),
        });
        response.end(body);
        return;
      }

      let body;
      try {
        body = await readBody(request);
      } catch (error) {
        writeJsonError(response, 413, error.message, 'INVALID_ARGUMENT');
        return;
      }

      const value = jsonBody(
        body,
        request.headers['content-type'],
        request.headers['content-encoding']
      );
      const model = modelOf(value);

      // Hot-read config.json on every catalogue or experiments refresh so users don't restart bridge.
      if (pathname === CATALOGUE_PATH) {
        const cfg = getConfig({ force: true });
        diag.setEnabled(cfg.diagnostics);
        forwardToCloud(
          { config: cfg, agentPool, diagnostics: diag, env, logger },
          request,
          response,
          body,
          model,
          (catalogue) => injectCatalogue(catalogue, cfg, slots, { logger }).catalogue,
          'fetchAvailableModels'
        );
        return;
      }

      if (pathname === EXPERIMENTS_PATH) {
        const cfg = getConfig({ force: true });
        diag.setEnabled(cfg.diagnostics);
        forwardToCloud(
          { config: cfg, agentPool, diagnostics: diag, env, logger },
          request,
          response,
          body,
          model,
          (experiments) => injectExperiments(experiments, cfg),
          'listExperiments'
        );
        return;
      }

      const cfg = getConfig({ force: false });
      diag.setEnabled(cfg.diagnostics);

      if (pathname === GENERATE_PATH && value) {
        const variant = resolveVariant(model, cfg.models);
        if (variant) {
          await handleExternalGeneration(cfg, variant, value, response);
          return;
        }
        // Never leak removed or unknown external model IDs (`agy-ext-*`) to Google Cloud Code.
        if (typeof model === 'string' && model.startsWith(MODEL_PREFIX)) {
          diag.record({ method: 'POST', url: '/bridge-external' + GENERATE_PATH, model, status: 400 });
          writeJsonError(
            response,
            400,
            `External model "${model}" is not present in config.json; restart Antigravity to refresh the catalog or restore it in config.json`
          );
          return;
        }
      }

      forwardToCloud(
        { config: cfg, agentPool, diagnostics: diag, env, logger },
        request,
        response,
        body,
        model
      );
    } catch (error) {
      logger?.error?.(`[antigravity-bridge] Unhandled proxy error: ${error.message}`);
      writeJsonError(response, 502, `Bridge internal error: ${error.message}`, 'INTERNAL');
    }
  });

  // Generation SSE responses can stay open for many minutes.
  server.requestTimeout = 0;

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(initialConfig.listen.port, initialConfig.listen.host, resolve);
  });

  const addr = server.address();
  const formattedHost = addr.address.includes(':') ? `[${addr.address}]` : addr.address;
  listenUrl = `http://${formattedHost}:${addr.port}`;

  return {
    server,
    url: listenUrl,
    port: addr.port,
    host: addr.address,
    slotTable: slots,
    signatures: sigStore,
    stability: promptStability,
    diagnostics: diag,
    async close() {
      diag.flush();
      server.closeAllConnections();
      agentPool.destroyAll();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
