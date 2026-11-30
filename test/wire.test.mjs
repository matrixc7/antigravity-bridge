import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';
import {
  joinApiPath,
  messagesFor,
  postStream,
  requestStreamNode,
  resolveProxyUrl,
  sanitizeJsonSchema,
  shouldBypassProxy,
  sseData,
  sseEvents,
  toolsFor,
} from '../src/wire.mjs';

describe('wire normalization, SSE parsing, retry & CONNECT tunneling', () => {
  it('joins API paths without duplicating /v1 or /v1beta', () => {
    assert.equal(joinApiPath('http://127.0.0.1:3425', 'v1', '/responses'), 'http://127.0.0.1:3425/v1/responses');
    assert.equal(joinApiPath('http://127.0.0.1:3425/v1', 'v1', '/responses'), 'http://127.0.0.1:3425/v1/responses');
    assert.equal(joinApiPath('https://api.example.com/v1/', 'v1', 'chat/completions'), 'https://api.example.com/v1/chat/completions');
    assert.equal(
      joinApiPath('http://127.0.0.1:3425/v1beta', 'v1beta', '/models/google-vertex/gemini-4:streamGenerateContent'),
      'http://127.0.0.1:3425/v1beta/models/google-vertex/gemini-4:streamGenerateContent'
    );
  });

  it('lowercases Gemini Schema types and converts integer keywords from strings', () => {
    const cleaned = sanitizeJsonSchema({
      type: 'OBJECT',
      minProperties: '1',
      maxProperties: '10',
      properties: {
        items: {
          type: 'ARRAY',
          minItems: '2',
          maxItems: '5',
          items: { type: 'STRING', minLength: '1', maxLength: '64' },
        },
      },
    });
    assert.deepEqual(cleaned, {
      type: 'object',
      minProperties: 1,
      maxProperties: 10,
      properties: {
        items: {
          type: 'array',
          minItems: 2,
          maxItems: 5,
          items: { type: 'string', minLength: 1, maxLength: 64 },
        },
      },
    });
  });

  it('matches functionResponse inside model role with dropped call.id (FIFO) and flushes trailing image parts', () => {
    const request = {
      systemInstruction: { parts: [{ text: 'System prompt' }] },
      contents: [
        { role: 'user', parts: [{ text: 'Inspect two files' }] },
        {
          role: 'model',
          parts: [
            { text: 'Thinking...', thought: true },
            { functionCall: { id: 'c1', name: 'read_file', args: { p: 'a' } } },
            { functionCall: { id: 'c2', name: 'read_file', args: { p: 'b' } } },
          ],
        },
        // Antigravity language_server quirk: functionResponse in role="model" with NO id!
        {
          role: 'model',
          parts: [
            { functionResponse: { name: 'read_file', response: { content: 'A' } } },
            {
              functionResponse: {
                name: 'read_file',
                response: { content: 'B' },
                parts: [{ inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } }],
              },
            },
          ],
        },
      ],
    };

    const msgs = messagesFor(request, { includeReasoningHistory: true });
    assert.equal(msgs[0].role, 'system');
    assert.equal(msgs[1].role, 'user');
    assert.equal(msgs[2].role, 'assistant');
    assert.equal(msgs[2].reasoning_content, 'Thinking...');
    assert.equal(msgs[3].role, 'tool');
    assert.equal(msgs[3].tool_call_id, 'c1');
    assert.equal(msgs[4].role, 'tool');
    assert.equal(msgs[4].tool_call_id, 'c2');
    // Trailing multimodal attachment from functionResponse.parts MUST be flushed as user message!
    assert.equal(msgs[5].role, 'user');
    assert.equal(msgs[5].content[0].type, 'image_url');
    assert.equal(msgs[5].content[0].image_url.url, 'data:image/png;base64,iVBORw0KGgo=');

    const noThought = messagesFor(request, { includeReasoningHistory: false });
    assert.equal(noThought[2].reasoning_content, undefined);
  });

  it('rejects unfinished tool calls and unmatched tool results', () => {
    assert.throws(
      () =>
        messagesFor({
          contents: [
            { role: 'model', parts: [{ functionCall: { id: 'c1', name: 'foo', args: {} } }] },
          ],
        }),
      /unfinished tool results/
    );
    assert.throws(
      () =>
        messagesFor({
          contents: [
            { role: 'user', parts: [{ functionResponse: { name: 'foo', response: {} } }] },
          ],
        }),
      /no matching call/
    );
  });

  it('extracts tools cleanly and rejects non-function tools', () => {
    const tools = toolsFor({
      tools: [
        {
          functionDeclarations: [
            { name: 'ls', description: 'list', parameters: { type: 'OBJECT', properties: { dir: { type: 'STRING' } } } },
          ],
        },
      ],
    });
    assert.equal(tools.length, 1);
    assert.equal(tools[0].function.parameters.type, 'object');
    assert.throws(() => toolsFor({ tools: [{ googleSearch: {} }] }), /does not support/);
  });

  it('parses chunked SSE streams including multi-byte UTF-8, comments and event names', async () => {
    const raw = Buffer.from(': ping\r\n\r\nevent: message_start\ndata: {"a":"你好"}\r\n\r\ndata: {"b":2}\n\n', 'utf8');
    // Split right through the multi-byte UTF-8 sequence
    const chunks = [raw.subarray(0, 39), raw.subarray(39, 41), raw.subarray(41)];
    const stream = Readable.from(chunks);
    const events = [];
    for await (const ev of sseEvents(stream)) events.push(ev);
    assert.deepEqual(events, [
      { event: 'message_start', data: '{"a":"你好"}' },
      { event: null, data: '{"b":2}' },
    ]);

    // Incomplete trailing event throws
    const bad = Readable.from([Buffer.from('data: {"partial":1')]);
    await assert.rejects(async () => {
      for await (const _ of sseData(bad)) {
        // consume
      }
    }, /incomplete event/);
  });

  it('enforces loopback bypass and NO_PROXY matching rules', () => {
    assert.equal(shouldBypassProxy('http://127.0.0.1:3425/v1/responses', ''), true);
    assert.equal(shouldBypassProxy('http://localhost:3425/v1/responses', ''), true);
    assert.equal(shouldBypassProxy('http://[::1]:3425/v1/responses', ''), true);
    assert.equal(shouldBypassProxy('http://127.0.0.2:8080/', ''), true);

    assert.equal(shouldBypassProxy('https://api.example.com/v1', 'example.com'), true);
    assert.equal(shouldBypassProxy('https://sub.example.com/v1', '.example.com'), true);
    assert.equal(shouldBypassProxy('https://notexample.com/v1', 'example.com'), false);
    assert.equal(shouldBypassProxy('https://api.example.com:8443/v1', 'example.com:443'), false);
    assert.equal(shouldBypassProxy('https://api.example.com:8443/v1', 'example.com:8443'), true);
    assert.equal(shouldBypassProxy('https://anything.test/', '*'), true);

    const env = { HTTPS_PROXY: 'http://127.0.0.1:7890', NO_PROXY: 'internal.local' };
    assert.equal(resolveProxyUrl('https://daily-cloudcode-pa.googleapis.com', { env })?.href, 'http://127.0.0.1:7890/');
    assert.equal(resolveProxyUrl('http://127.0.0.1:3425/v1/responses', { env }), null);
    assert.equal(resolveProxyUrl('https://api.internal.local/v1', { env }), null);
    assert.equal(resolveProxyUrl('https://daily-cloudcode-pa.googleapis.com', { upstreamProxy: 'direct', env }), null);

    // Whitespace-only uppercase env vars must not mask valid lowercase proxy/no_proxy vars
    assert.equal(
      resolveProxyUrl('https://api.example.com/v1', {
        env: { HTTPS_PROXY: '   ', https_proxy: 'http://127.0.0.1:7890' },
      })?.href,
      'http://127.0.0.1:7890/'
    );
    assert.equal(
      resolveProxyUrl('https://api.example.com/v1', {
        env: { HTTPS_PROXY: 'http://127.0.0.1:7890', NO_PROXY: '   ', no_proxy: 'example.com' },
      }),
      null
    );
  });

  it('retries only transient pre-response network errors up to 3 times and never retries HTTP errors or redirects', async () => {
    let attempts = 0;
    const res = await postStream(
      'https://api.example.com/v1/responses',
      { method: 'POST', body: '{}' },
      {
        delay: 5,
        logger: { error() {} },
        fetch: async () => {
          attempts += 1;
          if (attempts < 3) {
            const cause = Object.assign(new Error('socket reset'), { code: 'ECONNRESET' });
            throw new TypeError('fetch failed', { cause });
          }
          return { ok: true, status: 200 };
        },
      }
    );
    assert.equal(res.status, 200);
    assert.equal(attempts, 3);

    // Non-transient error (no cause.code, e.g. redirect error) is NOT retried
    let nonTransientAttempts = 0;
    await assert.rejects(
      () =>
        postStream(
          'https://api.example.com/v1/responses',
          { method: 'POST' },
          {
            delay: 5,
            logger: { error() {} },
            fetch: async () => {
              nonTransientAttempts += 1;
              throw new TypeError('redirect refused');
            },
          }
        ),
      /redirect refused/
    );
    assert.equal(nonTransientAttempts, 1);

    // Exhausted retries fail after 1 initial + 3 retries = 4 attempts
    let exhausted = 0;
    await assert.rejects(
      () =>
        postStream(
          'https://api.example.com/v1/responses',
          { method: 'POST' },
          {
            delay: 5,
            logger: { error() {} },
            fetch: async () => {
              exhausted += 1;
              throw new TypeError('fetch failed', { cause: { code: 'ETIMEDOUT', message: 'timed out' } });
            },
          }
        ),
      /retried 3 times/
    );
    assert.equal(exhausted, 4);

    // Non-transient TLS certificate errors must fail immediately without retry
    let tlsAttempts = 0;
    await assert.rejects(
      () =>
        postStream(
          'https://api.example.com/v1/responses',
          { method: 'POST' },
          {
            delay: 5,
            logger: { error() {} },
            fetch: async () => {
              tlsAttempts += 1;
              throw new TypeError('fetch failed', {
                cause: { code: 'DEPTH_ZERO_SELF_SIGNED_CERT', message: 'self-signed certificate' },
              });
            },
          }
        ),
      /fetch failed/
    );
    assert.equal(tlsAttempts, 1);
  });

  it('establishes an authenticated HTTP CONNECT tunnel over TLS end-to-end and rejects redirects', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-tls-'));
    let tlsServer;
    let proxyServer;
    try {
      const keyFile = path.join(tmpDir, 'key.pem');
      const certFile = path.join(tmpDir, 'cert.pem');
      execFileSync(
        'openssl',
        [
          'req', '-x509', '-newkey', 'rsa:2048',
          '-keyout', keyFile, '-out', certFile,
          '-days', '1', '-nodes',
          '-subj', '/CN=127.0.0.1',
          '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
        ],
        { stdio: 'ignore' }
      );
      const key = fs.readFileSync(keyFile);
      const cert = fs.readFileSync(certFile);

      tlsServer = https.createServer({ key, cert }, (req, res) => {
        if (req.url === '/redirect') {
          res.writeHead(302, { location: 'https://evil.example/' });
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end('data: {"ok":true}\r\n\r\n');
      });
      await new Promise((r) => tlsServer.listen(0, '127.0.0.1', r));
      const tlsPort = tlsServer.address().port;

      let sawConnectAuthority = null;
      let sawProxyAuth = null;
      proxyServer = http.createServer((_req, res) => {
        res.writeHead(405);
        res.end();
      });
      const openSockets = new Set();
      proxyServer.on('connect', (req, clientSocket, head) => {
        sawConnectAuthority = req.url;
        sawProxyAuth = req.headers['proxy-authorization'];
        const [host, portStr] = req.url.split(':');
        const upstream = net.connect(Number(portStr), host, () => {
          clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (head?.length) upstream.write(head);
          upstream.pipe(clientSocket);
          clientSocket.pipe(upstream);
        });
        openSockets.add(clientSocket);
        openSockets.add(upstream);
        const cleanupPair = () => {
          openSockets.delete(clientSocket);
          openSockets.delete(upstream);
          clientSocket.destroy();
          upstream.destroy();
        };
        upstream.on('error', cleanupPair);
        clientSocket.on('error', cleanupPair);
        upstream.on('close', cleanupPair);
        clientSocket.on('close', cleanupPair);
      });
      await new Promise((r) => proxyServer.listen(0, '127.0.0.1', r));
      const proxyPort = proxyServer.address().port;

      try {
        const res = await requestStreamNode(
          `https://127.0.0.1:${tlsPort}/sse`,
          { method: 'POST', body: '{}', redirect: 'error' },
          {
            proxyUrl: `http://alice:secret@127.0.0.1:${proxyPort}`,
            tlsOptions: { ca: cert },
          }
        );
        assert.equal(res.status, 200);
        assert.equal(sawConnectAuthority, `127.0.0.1:${tlsPort}`);
        assert.equal(sawProxyAuth, `Basic ${Buffer.from('alice:secret').toString('base64')}`);
        const items = [];
        for await (const d of sseData(res.body)) items.push(JSON.parse(d));
        assert.deepEqual(items, [{ ok: true }]);

        // Redirect must be refused without retry
        await assert.rejects(
          () =>
            requestStreamNode(
              `https://127.0.0.1:${tlsPort}/redirect`,
              { method: 'POST', body: '{}', redirect: 'error' },
              {
                proxyUrl: `http://alice:secret@127.0.0.1:${proxyPort}`,
                tlsOptions: { ca: cert },
              }
            ),
          /redirect/
        );
      } finally {
        for (const s of openSockets) s.destroy();
      }
    } finally {
      if (tlsServer) {
        tlsServer.closeAllConnections();
        await new Promise((r) => tlsServer.close(r));
      }
      if (proxyServer) {
        proxyServer.closeAllConnections();
        await new Promise((r) => proxyServer.close(r));
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('aborts a hanging CONNECT tunnel cleanly without leaking pending sockets', async () => {
    let connectEnded = false;
    let connectArrived;
    let serverSideSocket = null;
    const arrivedPromise = new Promise((resolve) => {
      connectArrived = resolve;
    });
    const hangingProxy = http.createServer((_req, res) => {
      res.writeHead(405);
      res.end();
    });
    hangingProxy.on('connect', (_req, clientSocket) => {
      serverSideSocket = clientSocket;
      connectArrived();
      clientSocket.on('end', () => {
        connectEnded = true;
        clientSocket.destroy();
      });
      clientSocket.on('close', () => {
        connectEnded = true;
      });
      clientSocket.resume();
      // Intentionally never respond to CONNECT so we can test abort cleanup.
    });
    await new Promise((r) => hangingProxy.listen(0, '127.0.0.1', r));
    try {
      const controller = new AbortController();
      const reqPromise = requestStreamNode(
        'https://example.test/v1/responses',
        { method: 'POST', body: '{}', signal: controller.signal },
        { proxyUrl: `http://127.0.0.1:${hangingProxy.address().port}` }
      );
      await arrivedPromise;
      controller.abort();
      await assert.rejects(() => reqPromise, /aborted/);
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(connectEnded, true);
    } finally {
      if (serverSideSocket && !serverSideSocket.destroyed) serverSideSocket.destroy();
      hangingProxy.closeAllConnections();
      await new Promise((r) => hangingProxy.close(r));
    }
  });
});
