import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import zlib from 'node:zlib';

export const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

const INTEGER_KEYWORDS = new Set([
  'minItems',
  'maxItems',
  'minLength',
  'maxLength',
  'minProperties',
  'maxProperties',
]);

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const CONNECT_RETRIES = 3;
const CONNECT_RETRY_DELAY_MS = 1000;

const NON_TRANSIENT_ERROR_CODES = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'CERT_SIGNATURE_FAILURE',
  'CERT_UNTRUSTED',
  'CERT_REJECTED',
  'HOSTNAME_MISMATCH',
  'ERR_UNESCAPED_CHARACTERS',
]);

export function isTransientNetworkCode(code) {
  if (typeof code !== 'string' || !code) return false;
  if (NON_TRANSIENT_ERROR_CODES.has(code)) return false;
  if (
    code.startsWith('ERR_TLS_') ||
    code.startsWith('CERT_') ||
    code.startsWith('ERR_HTTP_') ||
    code.startsWith('ERR_INVALID_')
  ) {
    return false;
  }
  return true;
}

export function stripBrackets(hostname) {
  return String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
}

export function isLoopbackHost(hostname) {
  const clean = stripBrackets(hostname);
  if (!clean) return false;
  if (clean === 'localhost' || clean === '::1') return true;
  if (/^127\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/.test(clean)) {
    return true;
  }
  return false;
}

export function normalizeBaseUrl(baseUrl) {
  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error('Invalid baseUrl (expected a valid https:// or loopback http:// URL)');
  }
  const local = isLoopbackHost(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new Error('The model endpoint must use HTTPS or loopback HTTP');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('The model endpoint must not contain credentials, a query, or a fragment');
  }
  return url.href.replace(/\/+$/, '');
}

/**
 * Joins `<baseUrl>` with an API version prefix (e.g. `v1` or `v1beta`) and an
 * endpoint path without duplicating the version prefix if the user already
 * included it in `baseUrl`.
 */
export function joinApiPath(baseUrl, versionPrefix, endpointPath) {
  const normalized = normalizeBaseUrl(baseUrl);
  const cleanPrefix = versionPrefix ? `/${versionPrefix.replace(/^\/+|\/+$/g, '')}` : '';
  const cleanEndpoint = `/${endpointPath.replace(/^\/+/, '')}`;
  if (cleanPrefix && normalized.endsWith(cleanPrefix)) {
    return `${normalized}${cleanEndpoint}`;
  }
  return `${normalized}${cleanPrefix}${cleanEndpoint}`;
}

export function sanitizeJsonSchema(schema) {
  if (Array.isArray(schema)) return schema.map(sanitizeJsonSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const out = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'type' && typeof value === 'string') {
      out[key] = value.toLowerCase();
    } else if (INTEGER_KEYWORDS.has(key) && typeof value === 'string' && /^\d+$/.test(value)) {
      out[key] = Number(value);
    } else {
      out[key] = sanitizeJsonSchema(value);
    }
  }
  return out;
}

export function ensureObjectSchema(schema) {
  const cleaned = sanitizeJsonSchema(schema);
  if (!cleaned || typeof cleaned !== 'object' || Array.isArray(cleaned)) {
    return { type: 'object', properties: {} };
  }
  if (!cleaned.type) cleaned.type = 'object';
  if (cleaned.type === 'object' && !cleaned.properties) {
    cleaned.properties = {};
  }
  return cleaned;
}

function contentParts(parts) {
  const out = [];
  for (const part of parts) {
    if (typeof part.text === 'string') {
      out.push({ type: 'text', text: part.text });
      continue;
    }
    if (part.inlineData?.mimeType?.startsWith('image/') && typeof part.inlineData.data === 'string') {
      out.push({
        type: 'image_url',
        image_url: { url: `data:${part.inlineData.mimeType};base64,${part.inlineData.data}` },
        mimeType: part.inlineData.mimeType,
        data: part.inlineData.data,
      });
      continue;
    }
    // Ignore metadata-only signature parts that carry no user-visible payload.
    const keys = Object.keys(part || {}).filter((k) => part[k] !== undefined);
    if (keys.length === 0 || keys.every((k) => k === 'thoughtSignature' || k === 'thought')) {
      continue;
    }
    throw new Error('The selected provider does not support this message attachment');
  }
  return out;
}

export function compactContent(parts) {
  if (parts.some((part) => part.type === 'image_url')) {
    return parts.map((part) => {
      if (part.type === 'image_url') {
        return { type: 'image_url', image_url: part.image_url };
      }
      return { type: 'text', text: part.text };
    });
  }
  return parts.map((part) => part.text).join('');
}

/**
 * Converts a Gemini `request` (`systemInstruction` + `contents`) into a
 * normalized message sequence. Handles Antigravity language_server quirks:
 * - `functionResponse` parts may appear in `role: "model"` contents;
 * - `functionResponse.id` may be omitted and is matched FIFO by `name`;
 * - `functionResponse.parts` multimodal attachments are preserved cleanly.
 */
export function messagesFor(request, { includeReasoningHistory = true } = {}) {
  const messages = [];
  const pendingCalls = [];
  const pendingUserParts = [];
  let callNumber = 0;

  if (request.systemInstruction?.parts?.length) {
    const parts = contentParts(request.systemInstruction.parts);
    if (parts.some((part) => part.type !== 'text')) {
      throw new Error('System instructions must contain text');
    }
    const text = compactContent(parts);
    if (text) messages.push({ role: 'system', content: text });
  }

  function flushPendingUserParts() {
    if (!pendingCalls.length && pendingUserParts.length) {
      messages.push({ role: 'user', content: compactContent(pendingUserParts), _parts: [...pendingUserParts] });
      pendingUserParts.length = 0;
    }
  }

  function addToolResult(result) {
    const position = pendingCalls.findIndex((call) =>
      result.id ? call.id === result.id : call.name === result.name
    );
    if (position < 0) {
      throw new Error('A tool result has no matching call in the conversation');
    }
    const [call] = pendingCalls.splice(position, 1);
    const value = result.response;
    const content = typeof value === 'string' ? value : JSON.stringify(value ?? {});
    const toolParts = result.parts?.length ? contentParts(result.parts) : [];
    messages.push({
      role: 'tool',
      tool_call_id: call.id,
      name: call.name,
      content,
      ...(toolParts.length ? { _resultParts: toolParts } : {}),
    });
    if (toolParts.length) pendingUserParts.push(...toolParts);
  }

  for (const item of request.contents || []) {
    if (item.role && item.role !== 'user' && item.role !== 'model') {
      throw new Error(`Unsupported message role: ${item.role}`);
    }
    const parts = [];
    for (const part of item.parts || []) {
      if (part.functionResponse) addToolResult(part.functionResponse);
      else parts.push(part);
    }
    if (item.role === 'model') {
      if (!parts.length) continue;
      if (pendingCalls.length) {
        throw new Error('The conversation has unfinished tool results');
      }
      flushPendingUserParts();
      const calls = [];
      const text = [];
      const thought = [];
      const thoughtSignatures = [];
      for (const part of parts) {
        if (part.functionCall) {
          const { name, args, id } = part.functionCall;
          if (!name) throw new Error('A tool call in the conversation has no name');
          const callId = id || `call_history_${++callNumber}`;
          calls.push({
            id: callId,
            type: 'function',
            function: { name, arguments: JSON.stringify(args ?? {}) },
            ...(part.thoughtSignature ? { _thoughtSignature: part.thoughtSignature } : {}),
          });
          pendingCalls.push({ id: callId, name });
        } else if (part.thought && typeof part.text === 'string') {
          if (part.text) thought.push(part.text);
          if (part.thoughtSignature) {
            thoughtSignatures.push({ text: part.text, thoughtSignature: part.thoughtSignature });
          }
        } else if (part.thought && part.thoughtSignature) {
          thoughtSignatures.push({ text: '', thoughtSignature: part.thoughtSignature });
        } else {
          text.push(...contentParts([part]));
        }
      }
      const content = compactContent(text);
      const message = {
        role: 'assistant',
        content: content || null,
        ...(text.length ? { _parts: text } : {}),
      };
      if (includeReasoningHistory && thought.length) {
        message.reasoning_content = thought.join('');
      }
      if (thoughtSignatures.length) {
        message._thoughtSignatures = thoughtSignatures;
      }
      if (calls.length) message.tool_calls = calls;
      if (message.content !== null || message.reasoning_content || message.tool_calls || message._thoughtSignatures) {
        messages.push(message);
      }
      continue;
    }

    for (const part of parts) {
      pendingUserParts.push(...contentParts([part]));
    }
    flushPendingUserParts();
  }

  if (pendingCalls.length) {
    throw new Error('The conversation has unfinished tool results');
  }
  flushPendingUserParts();
  return messages;
}

export function toolsFor(request) {
  const declarations = [];
  for (const group of request.tools || []) {
    if (!Array.isArray(group.functionDeclarations)) {
      throw new Error('The selected provider does not support a requested tool');
    }
    for (const declaration of group.functionDeclarations) {
      if (!declaration.name) throw new Error('A requested tool has no name');
      declarations.push({
        type: 'function',
        function: {
          name: declaration.name,
          ...(declaration.description ? { description: declaration.description } : {}),
          parameters: ensureObjectSchema(
            declaration.parametersJsonSchema ?? declaration.parameters ?? { type: 'object', properties: {} }
          ),
        },
      });
    }
  }
  return declarations;
}

async function* chunksOf(body) {
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    let ended = false;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) {
          ended = true;
          return;
        }
        if (value !== undefined) yield value;
      }
    } finally {
      if (!ended) {
        try { await reader.cancel(); } catch {}
      }
      try { reader.releaseLock(); } catch {}
    }
  } else if (body && typeof body[Symbol.asyncIterator] === 'function') {
    for await (const chunk of body) {
      yield chunk;
    }
  } else {
    throw new Error('Response body is not readable');
  }
}

export async function* sseEvents(body) {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of chunksOf(body)) {
    buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    let boundary;
    while ((boundary = /\r\n\r\n|\r\n\n|\n\r\n|\n\n|\r\r/.exec(buffer))) {
      const rawEvent = buffer.slice(0, boundary.index);
      buffer = buffer.slice(boundary.index + boundary[0].length);
      let eventName = null;
      const dataLines = [];
      for (const line of rawEvent.split(/\r\n|\r|\n/)) {
        if (line.startsWith(':')) continue;
        if (line.startsWith('event:')) {
          eventName = line.slice(6).replace(/^ /, '');
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).replace(/^ /, ''));
        }
      }
      if (dataLines.length) {
        yield { event: eventName, data: dataLines.join('\n') };
      }
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) {
    const nonCommentLines = buffer.split(/\r\n|\r|\n/).filter((l) => l.trim() && !l.startsWith(':'));
    if (nonCommentLines.length) {
      throw new Error('The model stream ended with an incomplete event');
    }
  }
}

export async function* sseData(body) {
  for await (const item of sseEvents(body)) {
    yield item.data;
  }
}

export function responseChunk(parts, finishReason) {
  const candidate = { index: 0, content: { role: 'model', parts } };
  if (finishReason) candidate.finishReason = finishReason;
  return { candidates: [candidate] };
}

export function decodeContentBuffer(buffer, encoding) {
  const enc = (encoding || 'identity').toLowerCase().trim();
  switch (enc) {
    case '':
    case 'identity':
      return buffer;
    case 'gzip':
    case 'x-gzip':
      return zlib.gunzipSync(buffer);
    case 'deflate':
      return zlib.inflateSync(buffer);
    case 'br':
      return zlib.brotliDecompressSync(buffer);
    default:
      throw new Error(`Unsupported content encoding: ${encoding}`);
  }
}

function decompressStream(stream, encoding) {
  const enc = (encoding || 'identity').toLowerCase().trim();
  if (!enc || enc === 'identity') return stream;
  let decoder;
  if (enc === 'gzip' || enc === 'x-gzip') decoder = zlib.createGunzip();
  else if (enc === 'deflate') decoder = zlib.createInflate();
  else if (enc === 'br') decoder = zlib.createBrotliDecompress();
  else return stream;
  stream.on('error', (err) => decoder.destroy(err));
  decoder.on('close', () => {
    if (!stream.destroyed) stream.destroy();
  });
  return stream.pipe(decoder);
}

export function shouldBypassProxy(targetUrl, noProxyEnv = '') {
  const url = targetUrl instanceof URL ? targetUrl : new URL(targetUrl);
  const host = stripBrackets(url.hostname);
  if (isLoopbackHost(host)) return true;

  const raw = String(noProxyEnv || '').trim();
  if (!raw) return false;
  const targetPort = String(url.port || (url.protocol === 'https:' ? 443 : 80));

  for (const item of raw.split(',')) {
    const entry = item.trim().toLowerCase();
    if (!entry) continue;
    if (entry === '*') return true;

    let entryHost = entry;
    let entryPort = null;
    if (entry.startsWith('[')) {
      const closeIdx = entry.indexOf(']');
      if (closeIdx > 0) {
        entryHost = entry.slice(1, closeIdx);
        if (entry[closeIdx + 1] === ':') entryPort = entry.slice(closeIdx + 2);
      }
    } else {
      const lastColon = entry.lastIndexOf(':');
      if (lastColon > 0 && entry.indexOf(':') === lastColon) {
        entryHost = entry.slice(0, lastColon);
        entryPort = entry.slice(lastColon + 1);
      }
    }
    if (entryPort && entryPort !== targetPort) continue;

    const cleanEntry = entryHost.replace(/^\.+/, '');
    if (!cleanEntry) continue;
    if (host === cleanEntry || host.endsWith(`.${cleanEntry}`)) {
      return true;
    }
  }
  return false;
}

function envStr(env, key) {
  const val = env?.[key];
  return typeof val === 'string' ? val.trim() : '';
}

export function resolveProxyUrl(targetUrl, { upstreamProxy, env = process.env } = {}) {
  const url = targetUrl instanceof URL ? targetUrl : new URL(targetUrl);
  const noProxy = envStr(env, 'NO_PROXY') || envStr(env, 'no_proxy');
  if (shouldBypassProxy(url, noProxy)) return null;

  let rawProxy = '';
  if (upstreamProxy === 'direct' || upstreamProxy === 'none') {
    return null;
  }
  if (typeof upstreamProxy === 'string' && upstreamProxy.trim()) {
    rawProxy = upstreamProxy.trim();
  } else if (url.protocol === 'https:') {
    rawProxy = envStr(env, 'HTTPS_PROXY') || envStr(env, 'https_proxy');
  } else if (url.protocol === 'http:') {
    rawProxy = envStr(env, 'HTTP_PROXY') || envStr(env, 'http_proxy');
  }
  if (!rawProxy) return null;

  let parsed;
  try {
    parsed = new URL(rawProxy);
  } catch {
    throw new Error('Invalid upstream proxy URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Unsupported upstream proxy protocol (expected http: or https:)');
  }
  return parsed;
}

export class HttpConnectHttpsAgent extends https.Agent {
  constructor(proxyUrl, options = {}) {
    super({ keepAlive: options.keepAlive ?? true, ...(options.agentOptions || {}) });
    this.proxyUrl = proxyUrl instanceof URL ? proxyUrl : new URL(proxyUrl);
    this.tlsOptions = options.tlsOptions || {};
    this.pendingConnects = new Set();
  }

  destroy() {
    for (const req of this.pendingConnects) {
      try { req.destroy(); } catch {}
    }
    this.pendingConnects.clear();
    super.destroy();
  }

  createConnection(options, callback) {
    const rawHost = options.host || options.hostname || options.servername;
    const cleanHost = stripBrackets(rawHost);
    const targetPort = Number(options.port || 443);
    const authority = cleanHost.includes(':') ? `[${cleanHost}]:${targetPort}` : `${cleanHost}:${targetPort}`;

    const headers = { Host: authority };
    if (this.proxyUrl.username || this.proxyUrl.password) {
      const creds = `${decodeURIComponent(this.proxyUrl.username)}:${decodeURIComponent(this.proxyUrl.password)}`;
      headers['Proxy-Authorization'] = `Basic ${Buffer.from(creds).toString('base64')}`;
    }

    const proxyClient = this.proxyUrl.protocol === 'https:' ? https : http;
    const proxyPort = Number(this.proxyUrl.port || (this.proxyUrl.protocol === 'https:' ? 443 : 80));
    const connectReq = proxyClient.request({
      hostname: stripBrackets(this.proxyUrl.hostname),
      port: proxyPort,
      method: 'CONNECT',
      path: authority,
      headers,
      agent: false,
      ...(this.proxyUrl.protocol === 'https:' && this.tlsOptions.proxyTls ? this.tlsOptions.proxyTls : {}),
    });
    this.pendingConnects.add(connectReq);

    let settled = false;
    const finishConnect = () => {
      this.pendingConnects.delete(connectReq);
    };
    const fail = (err) => {
      finishConnect();
      if (settled) return;
      settled = true;
      callback(err);
    };

    connectReq.once('close', finishConnect);
    connectReq.once('error', fail);
    connectReq.once('response', (res) => {
      res.resume();
      const err = new Error(`Proxy CONNECT to ${authority} rejected with HTTP ${res.statusCode}`);
      err.statusCode = res.statusCode;
      if (res.statusCode >= 500) err.code = 'EPROXYCONNECT';
      fail(err);
    });
    connectReq.once('connect', (res, socket, head) => {
      finishConnect();
      if (settled) {
        socket.destroy();
        return;
      }
      if (res.statusCode !== 200) {
        socket.destroy();
        const err = new Error(`Proxy CONNECT to ${authority} failed with HTTP ${res.statusCode}`);
        err.statusCode = res.statusCode;
        if (res.statusCode >= 500) err.code = 'EPROXYCONNECT';
        fail(err);
        return;
      }
      settled = true;
      if (head && head.length > 0) {
        socket.unshift(head);
      }
      const servername = net.isIP(cleanHost) ? undefined : (options.servername || cleanHost);
      const tlsSocket = tls.connect({
        socket,
        host: cleanHost,
        servername,
        rejectUnauthorized: options.rejectUnauthorized ?? this.tlsOptions.rejectUnauthorized ?? true,
        ...(this.tlsOptions.ca ? { ca: this.tlsOptions.ca } : {}),
      });
      callback(null, tlsSocket);
    });
    connectReq.end();
  }
}

export function createConnectAgent(proxyUrl, options = {}) {
  return new HttpConnectHttpsAgent(proxyUrl, options);
}

function makeAbortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  return err;
}

function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(makeAbortError(signal));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeAbortError(signal));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function createHeadersView(rawHeadersObj) {
  const lower = new Map();
  for (const [k, v] of Object.entries(rawHeadersObj || {})) {
    lower.set(k.toLowerCase(), Array.isArray(v) ? v.join(', ') : String(v ?? ''));
  }
  return {
    get(name) {
      return lower.get(String(name).toLowerCase()) ?? null;
    },
    has(name) {
      return lower.has(String(name).toLowerCase());
    },
    entries() {
      return lower.entries();
    },
    raw: rawHeadersObj,
  };
}

export function requestStreamNode(urlString, init = {}, { proxyUrl, tlsOptions } = {}) {
  return new Promise((resolve, reject) => {
    const signal = init.signal;
    if (signal?.aborted) {
      reject(makeAbortError(signal));
      return;
    }
    const target = new URL(urlString);
    const isHttps = target.protocol === 'https:';
    const proxy = proxyUrl ? (proxyUrl instanceof URL ? proxyUrl : new URL(proxyUrl)) : null;

    let agent = false;
    let ephemeralAgent = null;
    const headers = { ...(init.headers || {}) };
    const bodyBuf = init.body === undefined || init.body === null
      ? null
      : Buffer.isBuffer(init.body)
        ? init.body
        : Buffer.from(String(init.body), 'utf8');
    if (bodyBuf !== null && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
      headers['content-length'] = String(bodyBuf.length);
    }

    let req;
    if (isHttps) {
      if (proxy) {
        ephemeralAgent = createConnectAgent(proxy, { keepAlive: false, tlsOptions });
        agent = ephemeralAgent;
      }
      req = https.request({
        protocol: target.protocol,
        hostname: stripBrackets(target.hostname),
        port: target.port || 443,
        path: `${target.pathname}${target.search}`,
        method: init.method || 'GET',
        headers,
        agent,
        ...(tlsOptions?.ca ? { ca: tlsOptions.ca } : {}),
        ...(tlsOptions?.rejectUnauthorized !== undefined ? { rejectUnauthorized: tlsOptions.rejectUnauthorized } : {}),
      });
    } else if (proxy) {
      const proxyClient = proxy.protocol === 'https:' ? https : http;
      const proxyHeaders = { ...headers, host: target.host };
      if (proxy.username || proxy.password) {
        const creds = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
        proxyHeaders['proxy-authorization'] = `Basic ${Buffer.from(creds).toString('base64')}`;
      }
      req = proxyClient.request({
        hostname: stripBrackets(proxy.hostname),
        port: proxy.port || (proxy.protocol === 'https:' ? 443 : 80),
        method: init.method || 'GET',
        path: target.href,
        headers: proxyHeaders,
        agent: false,
      });
    } else {
      req = http.request({
        protocol: target.protocol,
        hostname: stripBrackets(target.hostname),
        port: target.port || 80,
        path: `${target.pathname}${target.search}`,
        method: init.method || 'GET',
        headers,
        agent: false,
      });
    }

    let settled = false;
    let activeRes = null;

    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
      if (ephemeralAgent) {
        ephemeralAgent.destroy();
        ephemeralAgent = null;
      }
    };

    const onAbort = () => {
      const err = makeAbortError(signal);
      req.destroy(err);
      if (activeRes) activeRes.destroy(err);
      if (!settled) {
        settled = true;
        cleanup();
        reject(err);
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    req.once('error', (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (signal?.aborted) {
        reject(makeAbortError(signal));
        return;
      }
      if (isTransientNetworkCode(error?.code)) {
        reject(new TypeError('fetch failed', { cause: error }));
      } else {
        reject(error);
      }
    });

    req.once('response', (res) => {
      if (settled) {
        res.destroy();
        return;
      }
      settled = true;
      const status = res.statusCode || 0;
      if (REDIRECT_STATUSES.has(status) && init.redirect === 'error') {
        res.destroy();
        cleanup();
        reject(new Error(`Model provider attempted a redirect (HTTP ${status}), which is refused`));
        return;
      }

      const decodedStream = decompressStream(res, res.headers['content-encoding']);
      activeRes = decodedStream;
      decodedStream.once('close', cleanup);
      decodedStream.once('end', cleanup);
      res.once('close', cleanup);

      const headersView = createHeadersView(res.headers);
      resolve({
        ok: status >= 200 && status < 300,
        status,
        statusText: res.statusMessage || '',
        headers: headersView,
        body: decodedStream,
        async text() {
          const chunks = [];
          for await (const chunk of decodedStream) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
          return Buffer.concat(chunks).toString('utf8');
        },
        async json() {
          return JSON.parse(await this.text());
        },
      });
    });

    if (bodyBuf !== null) req.end(bodyBuf);
    else req.end();
  });
}

function networkCause(error) {
  const cause = error?.cause;
  if (!cause) return '';
  const code = cause.code || cause.name;
  return [code, cause.message]
    .filter(Boolean)
    .filter((part, index, parts) => parts.indexOf(part) === index)
    .join(': ');
}

/**
 * Sends a streaming request. Only transient pre-response network errors
 * (`TypeError` carrying a string `error.cause.code`) are retried up to 3 times
 * with exponential backoff (1s / 2s / 4s). Redirects and any HTTP status
 * response are never retried.
 */
export async function postStream(
  url,
  init = {},
  {
    fetch: customFetch,
    upstreamProxy,
    env = process.env,
    tlsOptions,
    delay = CONNECT_RETRY_DELAY_MS,
    maxRetries = CONNECT_RETRIES,
    logger = console,
  } = {}
) {
  const requestInit = { ...init, redirect: 'error' };
  const proxyUrl = customFetch ? null : resolveProxyUrl(url, { upstreamProxy, env });
  const send = customFetch || ((targetUrl, opts) => requestStreamNode(targetUrl, opts, { proxyUrl, tlsOptions }));

  for (let attempt = 1; ; attempt += 1) {
    try {
      return await send(url, requestInit);
    } catch (error) {
      if (
        requestInit.signal?.aborted ||
        !(error instanceof TypeError) ||
        !isTransientNetworkCode(error.cause?.code)
      ) {
        throw error;
      }
      const cause = networkCause(error);
      if (attempt > maxRetries) {
        throw new Error(
          `${error.message}${cause ? ` (${cause})` : ''} (retried ${maxRetries} times)`,
          { cause: error }
        );
      }
      logger?.error?.(
        `[antigravity-bridge] Model request failed before response${cause ? ` (${cause})` : ''}; retry ${attempt}/${maxRetries}.`
      );
      await sleepAbortable(delay * 2 ** (attempt - 1), requestInit.signal);
    }
  }
}

const HTTP_STATUS_CATEGORIES = {
  400: 'bad_request', 401: 'authentication_failed', 403: 'permission_denied',
  404: 'not_found', 408: 'request_timeout', 429: 'rate_limited',
};
const SAFE_STREAM_CATEGORIES = new Set([
  'authentication_error', 'invalid_api_key', 'permission_error', 'rate_limit_error',
  'overloaded_error', 'invalid_request_error', 'not_found_error', 'server_error',
  'api_error', 'context_length_exceeded', 'insufficient_quota', 'model_not_found',
  'UNAUTHENTICATED', 'PERMISSION_DENIED', 'RESOURCE_EXHAUSTED', 'INVALID_ARGUMENT',
  'NOT_FOUND', 'INTERNAL', 'UNAVAILABLE', 'DEADLINE_EXCEEDED',
]);

function httpStatusCategory(status) {
  return HTTP_STATUS_CATEGORIES[status] ||
    (status >= 400 && status < 500 ? 'client_error' : status >= 500 && status < 600 ? 'server_error' : 'unexpected_status');
}

export async function httpError(response, protocol) {
  try { await response.text(); } catch {}
  return new Error(`Model provider${protocol ? ` (${protocol})` : ''} returned HTTP ${response.status} (${httpStatusCategory(response.status)})`);
}

export function streamError(protocol, errObj) {
  const hit = [errObj?.type, errObj?.code, errObj?.status].find(
    (v) => (typeof v === 'string' && SAFE_STREAM_CATEGORIES.has(v)) || (typeof v === 'number' && v >= 400 && v < 600)
  );
  const category = typeof hit === 'number' ? httpStatusCategory(hit) : hit || 'upstream_stream_error';
  return new Error(`Upstream ${protocol} stream error (${category})`);
}
