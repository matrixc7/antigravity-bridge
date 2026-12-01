import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { describe, it } from 'node:test';
import { generateAnthropic } from '../src/adapters/anthropic.mjs';
import { generateChat } from '../src/adapters/chat.mjs';
import { generateGemini } from '../src/adapters/gemini.mjs';
import { generateResponses } from '../src/adapters/responses.mjs';
import { ConfigLoader, validateConfig } from '../src/config.mjs';
import {
  CATALOGUE_PATH,
  EXPERIMENTS_PATH,
  GENERATE_PATH,
  HEALTH_PATH,
  startBridgeServer,
} from '../src/proxy.mjs';
import { PLACEHOLDER_SIGNATURE } from '../src/signatures.mjs';

async function httpRequest(url, { method = 'GET', headers = {}, body } = {}) {
  const res = await fetch(url, {
    method,
    headers,
    body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  });
  return { status: res.status, headers: res.headers, text: await res.text() };
}

describe('Loopback proxy server end-to-end integration', () => {
  it('rewrites catalogue & experiments with hot-reload, isolates external models, forwards official traffic & preserves privacy', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-proxy-'));
    const dataDir = path.join(tmpDir, 'data');
    const cfgPath = path.join(tmpDir, 'config.json');

    const officialRequests = [];
    const mockCloud = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks).toString('utf8');
      officialRequests.push({ path: req.url, auth: req.headers.authorization, body: raw });

      if (req.url === CATALOGUE_PATH) {
        const payload = JSON.stringify({
          models: {
            'gemini-official': {
              displayName: 'Gemini Official',
              model: 'MODEL_PLACEHOLDER_M10',
            },
          },
          groupedModels: {},
          agentModelSorts: [{ groups: [{ modelIds: ['gemini-official'] }] }],
        });
        // Test gzip decoding on catalogue rewrite!
        const gz = zlib.gzipSync(Buffer.from(payload, 'utf8'));
        res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
        res.end(gz);
        return;
      }
      if (req.url === EXPERIMENTS_PATH) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            flags: [
              {
                flagId: 7,
                name: 'orchestrator-model-roles',
                stringValue: JSON.stringify({ orchestrators: ['gemini-official'], executors: ['gemini-official'] }),
              },
              {
                flagId: 8,
                name: 'enable-orchestrator-model-selection',
                boolValue: false,
              },
            ],
          })
        );
        return;
      }
      if (req.url.startsWith(GENERATE_PATH)) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(
          `data: ${JSON.stringify({ response: { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'from-google' }] }, finishReason: 'STOP' }] } })}\r\n\r\n`
        );
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"passthrough":true}');
    });

    const externalCalls = [];
    const mockExternal = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      externalCalls.push({ url: req.url, headers: req.headers, body: parsed });

      if (parsed.model === 'fail-model') {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'upstream exploded' } }));
        return;
      }

      if (req.url === '/v1/responses') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const hasToolOutput = parsed.input.some((i) => i.type === 'function_call_output');
        if (!hasToolOutput) {
          res.write(
            `data: ${JSON.stringify({
              type: 'response.completed',
              response: {
                status: 'completed',
                output: [
                  { type: 'reasoning', id: 'rs_1', encrypted_content: 'secret_enc_reasoning' },
                  { type: 'function_call', id: 'fc_1', call_id: 'call_ext_1', name: 'read_file', arguments: '{"p":"x"}' },
                ],
                usage: { input_tokens: 200, output_tokens: 30, total_tokens: 230, input_tokens_details: { cached_tokens: 150 } },
              },
            })}\n\n`
          );
        } else {
          res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'done!' })}\n\n`);
          res.write(
            `data: ${JSON.stringify({
              type: 'response.completed',
              response: {
                status: 'completed',
                output: [],
                usage: { input_tokens: 250, output_tokens: 10, total_tokens: 260, input_tokens_details: { cached_tokens: 200 } },
              },
            })}\n\n`
          );
        }
        res.end();
        return;
      }

      if (req.url === '/v1/messages') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 10, cache_read_input_tokens: 90, cache_creation_input_tokens: 20, output_tokens: 1 } } })}\n\n`);
        res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`);
        res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'claude-ok' } })}\n\n`);
        res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
        res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 12 } })}\n\n`);
        res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
        res.end();
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise((r) => mockCloud.listen(0, '127.0.0.1', r));
    await new Promise((r) => mockExternal.listen(0, '127.0.0.1', r));

    const cloudUrl = `http://127.0.0.1:${mockCloud.address().port}`;
    const extUrl = `http://127.0.0.1:${mockExternal.address().port}`;

    const initialConfig = {
      listen: '127.0.0.1:0',
      upstreamCloudEndpoint: cloudUrl,
      diagnostics: true,
      providers: {
        magpie: { baseUrl: extUrl, apiKey: 'ext-provider-secret-key' },
      },
      models: [
        {
          id: 'gpt5',
          label: 'GPT-5.4 · Local',
          provider: 'magpie',
          model: 'gpt-5.4',
          protocol: 'responses',
          contextTokens: 922000,
          maxOutputTokens: 128000,
          efforts: ['high', 'ultra'],
          roles: ['orchestrator', 'executor'],
        },
        {
          id: 'broken',
          label: 'Broken · Local',
          provider: 'magpie',
          model: 'fail-model',
          protocol: 'responses',
          contextTokens: 100000,
          maxOutputTokens: 8192,
          roles: [],
        },
      ],
    };
    fs.writeFileSync(cfgPath, JSON.stringify(initialConfig), 'utf8');

    const bridge = await startBridgeServer({
      configLoader: new ConfigLoader(cfgPath),
      dataDir,
    });

    try {
      // 1. Health endpoint reports actual bound port (even when configured with port 0)
      const health = await httpRequest(`${bridge.url}${HEALTH_PATH}`);
      assert.equal(health.status, 200);
      const healthJson = JSON.parse(health.text);
      assert.equal(healthJson.ok, true);
      assert.equal(healthJson.listen, bridge.url);

      // 2. Catalogue injection (with gzip upstream)
      const catRes1 = await httpRequest(`${bridge.url}${CATALOGUE_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer google-oauth-token' },
        body: {},
      });
      assert.equal(catRes1.status, 200);
      const cat1 = JSON.parse(catRes1.text);
      assert.ok(cat1.models['gemini-official']);
      assert.ok(cat1.models['agy-ext-gpt5-high']);
      assert.ok(cat1.models['agy-ext-gpt5-ultra']);
      assert.equal(cat1.models['agy-ext-gpt5-high'].maxTokens, 922000);

      // 3. Hot-reload: edit config.json to add Claude model WITHOUT restarting bridge!
      initialConfig.models.push({
        id: 'claude',
        label: 'Claude · Local',
        provider: 'magpie',
        model: 'claude-sonnet-4-6',
        protocol: 'anthropic',
        contextTokens: 200000,
        maxOutputTokens: 32768,
        roles: ['orchestrator'],
      });
      fs.writeFileSync(cfgPath, JSON.stringify(initialConfig), 'utf8');

      const catRes2 = await httpRequest(`${bridge.url}${CATALOGUE_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: {},
      });
      const cat2 = JSON.parse(catRes2.text);
      assert.ok(cat2.models['agy-ext-claude']);

      // 4. Experiments injection includes extended effort `ultra` and hot-reloaded `claude`
      const expRes = await httpRequest(`${bridge.url}${EXPERIMENTS_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: {},
      });
      const exp = JSON.parse(expRes.text);
      const roles = JSON.parse(exp.flags.find((f) => f.name === 'orchestrator-model-roles').stringValue);
      assert.ok(roles.orchestrators.includes('agy-ext-gpt5'));
      assert.ok(roles.orchestrators.includes('agy-ext-gpt5-ultra'));
      assert.ok(roles.orchestrators.includes('agy-ext-claude'));
      assert.equal(exp.flags.find((f) => f.name === 'enable-orchestrator-model-selection').boolValue, true);

      // 5. External generation Turn 1 & Turn 2: NEVER hits Google, NEVER leaks Google token, isolates signature!
      const cloudCountBefore = officialRequests.length;
      const gen1 = await httpRequest(`${bridge.url}${GENERATE_PATH}?alt=sse`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer SECRET-GOOGLE-OAUTH-TOKEN' },
        body: {
          project: 'p1',
          model: 'agy-ext-gpt5-ultra',
          request: {
            sessionId: 'sess-alpha',
            contents: [{ role: 'user', parts: [{ text: 'TOP-SECRET-USER-PROMPT-TEXT' }] }],
          },
        },
      });
      assert.equal(gen1.status, 200);
      assert.equal(officialRequests.length, cloudCountBefore, 'external generation must NEVER reach Google');
      assert.equal(externalCalls[0].headers.authorization, 'Bearer ext-provider-secret-key');
      assert.ok(!gen1.text.includes('secret_enc_reasoning'), 'encrypted reasoning must be concealed from language_server');
      assert.ok(gen1.text.includes(PLACEHOLDER_SIGNATURE));

      // Turn 2: language_server sends placeholder signature back with dropped call.id -> bridge restores encrypted_content!
      const gen2 = await httpRequest(`${bridge.url}${GENERATE_PATH}?alt=sse`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: {
          model: 'agy-ext-gpt5-ultra',
          request: {
            sessionId: 'sess-alpha',
            contents: [
              { role: 'user', parts: [{ text: 'TOP-SECRET-USER-PROMPT-TEXT' }] },
              {
                role: 'model',
                parts: [
                  {
                    functionCall: { name: 'read_file', args: { p: 'x' } },
                    thoughtSignature: PLACEHOLDER_SIGNATURE,
                  },
                ],
              },
              {
                role: 'model',
                parts: [{ functionResponse: { name: 'read_file', response: { ok: true } } }],
              },
            ],
          },
        },
      });
      assert.equal(gen2.status, 200);
      assert.ok(gen2.text.includes('done!'));
      assert.equal(externalCalls[1].body.input[1].type, 'reasoning');
      assert.equal(externalCalls[1].body.input[1].encrypted_content, 'secret_enc_reasoning');

      // 6. Hot-reloaded Anthropic model works immediately
      const genClaude = await httpRequest(`${bridge.url}${GENERATE_PATH}?alt=sse`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: {
          model: 'agy-ext-claude',
          request: { contents: [{ role: 'user', parts: [{ text: 'hi claude' }] }] },
        },
      });
      assert.equal(genClaude.status, 200);
      assert.ok(genClaude.text.includes('claude-ok'));
      assert.ok(genClaude.text.includes('"promptTokenCount":120'));

      // 7. Upstream HTTP 500 maps to non-retryable HTTP 400
      const genFail = await httpRequest(`${bridge.url}${GENERATE_PATH}?alt=sse`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: {
          model: 'agy-ext-broken',
          request: { contents: [{ role: 'user', parts: [{ text: 'boom' }] }] },
        },
      });
      assert.equal(genFail.status, 400);
      assert.match(genFail.text, /HTTP 500 \(server_error\)/);
      assert.ok(!genFail.text.includes('upstream exploded'));

      // 8. Official model still passes straight through to Google with original Google OAuth token!
      const genOfficial = await httpRequest(`${bridge.url}${GENERATE_PATH}?alt=sse`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer SECRET-GOOGLE-OAUTH-TOKEN' },
        body: {
          model: 'gemini-official',
          request: { contents: [{ role: 'user', parts: [{ text: 'hello google' }] }] },
        },
      });
      assert.equal(genOfficial.status, 200);
      assert.ok(genOfficial.text.includes('from-google'));
      assert.equal(officialRequests.at(-1).auth, 'Bearer SECRET-GOOGLE-OAUTH-TOKEN');

      // 8b. Removed/unknown `agy-ext-*` model returns HTTP 400 and NEVER leaks to Google!
      const cloudCountBeforeUnknown = officialRequests.length;
      const genUnknownExt = await httpRequest(`${bridge.url}${GENERATE_PATH}?alt=sse`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer SECRET-GOOGLE-OAUTH-TOKEN' },
        body: {
          model: 'agy-ext-deleted-model',
          request: { contents: [{ role: 'user', parts: [{ text: 'must not reach google' }] }] },
        },
      });
      assert.equal(genUnknownExt.status, 400);
      assert.equal(officialRequests.length, cloudCountBeforeUnknown);

      // 8c. Gzipped incoming JSON request for configured external model still routes externally!
      const gzBody = zlib.gzipSync(
        Buffer.from(
          JSON.stringify({
            model: 'agy-ext-claude',
            request: { contents: [{ role: 'user', parts: [{ text: 'gzipped request' }] }] },
          })
        )
      );
      const genGzipExt = await fetch(`${bridge.url}${GENERATE_PATH}?alt=sse`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
        body: gzBody,
      });
      assert.equal(genGzipExt.status, 200);
      assert.ok((await genGzipExt.text()).includes('claude-ok'));
      assert.equal(officialRequests.length, cloudCountBeforeUnknown);

      // 9. Verify diagnostics files are 0600 and contain ZERO prompt text or credentials!
      bridge.diagnostics.flush();
      const summaryFile = path.join(dataDir, 'bridge-summary.json');
      const callsFile = path.join(dataDir, 'external-calls.jsonl');
      assert.equal(fs.statSync(summaryFile).mode & 0o777, 0o600);
      assert.equal(fs.statSync(callsFile).mode & 0o777, 0o600);
      const combinedLogs = fs.readFileSync(summaryFile, 'utf8') + fs.readFileSync(callsFile, 'utf8');
      assert.ok(!combinedLogs.includes('TOP-SECRET-USER-PROMPT-TEXT'));
      assert.ok(!combinedLogs.includes('SECRET-GOOGLE-OAUTH-TOKEN'));
      assert.ok(!combinedLogs.includes('ext-provider-secret-key'));
    } finally {
      await bridge.close();
      await new Promise((r) => mockCloud.close(r));
      await new Promise((r) => mockExternal.close(r));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('forwards official HTTPS traffic through HTTPS_PROXY CONNECT tunnel with SNI and keepAlive reuse', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-connect-'));
    const openSockets = new Set();
    let tlsCloud;
    let connectProxy;
    let bridge;
    try {
      const keyFile = path.join(tmpDir, 'key.pem');
      const certFile = path.join(tmpDir, 'cert.pem');
      execFileSync(
        'openssl',
        [
          'req', '-x509', '-newkey', 'rsa:2048',
          '-keyout', keyFile, '-out', certFile,
          '-days', '1', '-nodes',
          '-subj', '/CN=cloud-mock.test',
          '-addext', 'subjectAltName=DNS:cloud-mock.test',
        ],
        { stdio: 'ignore' }
      );
      const key = fs.readFileSync(keyFile);
      const cert = fs.readFileSync(certFile);

      let tlsRequests = 0;
      tlsCloud = https.createServer({ key, cert }, (req, res) => {
        tlsRequests += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ models: {}, agentModelSorts: [], reqCount: tlsRequests }));
      });
      await new Promise((r) => tlsCloud.listen(0, '127.0.0.1', r));
      const tlsPort = tlsCloud.address().port;

      const connectAuthorities = [];
      connectProxy = http.createServer((_req, res) => {
        res.writeHead(405);
        res.end();
      });
      connectProxy.on('connect', (req, clientSocket, head) => {
        connectAuthorities.push(req.url);
        // Route virtual domain `cloud-mock.test:443` to our local TLS server completely offline.
        const upstream = net.connect(tlsPort, '127.0.0.1', () => {
          clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (head?.length) upstream.write(head);
          upstream.pipe(clientSocket);
          clientSocket.pipe(upstream);
        });
        openSockets.add(clientSocket);
        openSockets.add(upstream);
        const cleanup = () => {
          openSockets.delete(clientSocket);
          openSockets.delete(upstream);
          clientSocket.destroy();
          upstream.destroy();
        };
        upstream.on('error', cleanup);
        clientSocket.on('error', cleanup);
        upstream.on('close', cleanup);
        clientSocket.on('close', cleanup);
      });
      await new Promise((r) => connectProxy.listen(0, '127.0.0.1', r));
      const proxyPort = connectProxy.address().port;

      const config = validateConfig({
        listen: '127.0.0.1:0',
        upstreamCloudEndpoint: 'https://cloud-mock.test',
        diagnostics: false,
        providers: {},
        models: [],
      });

      bridge = await startBridgeServer({
        config,
        env: { HTTPS_PROXY: `http://127.0.0.1:${proxyPort}` },
        tlsOptions: { ca: cert },
      });

      const r1 = await httpRequest(`${bridge.url}${CATALOGUE_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: {},
      });
      const r2 = await httpRequest(`${bridge.url}${CATALOGUE_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: {},
      });
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);
      assert.equal(JSON.parse(r2.text).reqCount, 2);
      assert.equal(connectAuthorities[0], 'cloud-mock.test:443');
      // keepAlive agent reuses the established CONNECT tunnel!
      assert.equal(connectAuthorities.length, 1);
    } finally {
      if (bridge) await bridge.close();
      for (const s of openSockets) s.destroy();
      if (tlsCloud) {
        tlsCloud.closeAllConnections();
        await new Promise((r) => tlsCloud.close(r));
      }
      if (connectProxy) {
        connectProxy.closeAllConnections();
        await new Promise((r) => connectProxy.close(r));
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('returns HTTP 502 instead of crashing when HTTPS_PROXY has an unsupported protocol', async () => {
    const config = validateConfig({
      listen: '127.0.0.1:0',
      upstreamCloudEndpoint: 'https://daily-cloudcode-pa.googleapis.com',
      diagnostics: false,
      providers: {},
      models: [],
    });
    const bridge = await startBridgeServer({
      config,
      env: { HTTPS_PROXY: 'socks5://127.0.0.1:1080' },
      logger: { error() {} },
    });
    try {
      const res = await httpRequest(`${bridge.url}${CATALOGUE_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: {},
      });
      assert.equal(res.status, 502);
      assert.match(res.text, /Unsupported upstream proxy protocol/);
    } finally {
      await bridge.close();
    }
  });

  it('preserves distinct Anthropic non-tool thinking signatures across multiple turns through the proxy', async () => {
    const capturedBodies = [];
    let turnNum = 0;
    const mockAnthropic = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      capturedBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      turnNum += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 50, output_tokens: 1 } } })}\n\n`);
      res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } })}\n\n`);
      res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: `Thought turn ${turnNum}` } })}\n\n`);
      res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: `sig_turn_${turnNum}` } })}\n\n`);
      res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
      res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } })}\n\n`);
      res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: `Answer ${turnNum}` } })}\n\n`);
      res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 1 })}\n\n`);
      res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 10 } })}\n\n`);
      res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
      res.end();
    });
    await new Promise((r) => mockAnthropic.listen(0, '127.0.0.1', r));
    const config = validateConfig({
      listen: '127.0.0.1:0',
      upstreamCloudEndpoint: 'https://daily-cloudcode-pa.googleapis.com',
      diagnostics: false,
      providers: { ant: { baseUrl: `http://127.0.0.1:${mockAnthropic.address().port}` } },
      models: [
        {
          id: 'claude',
          label: 'Claude',
          provider: 'ant',
          model: 'claude-sonnet-4-6',
          protocol: 'anthropic',
          contextTokens: 200000,
          maxOutputTokens: 32768,
          efforts: ['high'],
        },
      ],
    });
    const bridge = await startBridgeServer({ config });
    try {
      // Turn 1
      const r1 = await httpRequest(`${bridge.url}${GENERATE_PATH}?alt=sse`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: { model: 'agy-ext-claude-high', request: { contents: [{ role: 'user', parts: [{ text: 'Q1' }] }] } },
      });
      assert.equal(r1.status, 200);
      assert.ok(!r1.text.includes('sig_turn_1'));
      assert.ok(r1.text.includes(PLACEHOLDER_SIGNATURE));

      // Turn 2 (language_server sends Turn 1's merged thought + placeholder signature back)
      const r2 = await httpRequest(`${bridge.url}${GENERATE_PATH}?alt=sse`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: {
          model: 'agy-ext-claude-high',
          request: {
            contents: [
              { role: 'user', parts: [{ text: 'Q1' }] },
              {
                role: 'model',
                parts: [
                  { text: 'Thought turn 1', thought: true, thoughtSignature: PLACEHOLDER_SIGNATURE },
                  { text: 'Answer 1' },
                ],
              },
              { role: 'user', parts: [{ text: 'Q2' }] },
            ],
          },
        },
      });
      assert.equal(r2.status, 200);

      // Turn 3 (both Turn 1 and Turn 2 thinking blocks must keep their own distinct signatures!)
      const r3 = await httpRequest(`${bridge.url}${GENERATE_PATH}?alt=sse`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: {
          model: 'agy-ext-claude-high',
          request: {
            contents: [
              { role: 'user', parts: [{ text: 'Q1' }] },
              {
                role: 'model',
                parts: [
                  { text: 'Thought turn 1', thought: true },
                  { text: '', thought: true, thoughtSignature: PLACEHOLDER_SIGNATURE },
                  { text: 'Answer 1' },
                ],
              },
              { role: 'user', parts: [{ text: 'Q2' }] },
              {
                role: 'model',
                parts: [
                  { text: 'Thought turn 2', thought: true, thoughtSignature: PLACEHOLDER_SIGNATURE },
                  { text: 'Answer 2' },
                ],
              },
              { role: 'user', parts: [{ text: 'Q3' }] },
            ],
          },
        },
      });
      assert.equal(r3.status, 200);
      const turn3Msgs = capturedBodies[2].messages;
      assert.deepEqual(turn3Msgs[1].content[0], {
        type: 'thinking',
        thinking: 'Thought turn 1',
        signature: 'sig_turn_1',
      });
      assert.deepEqual(turn3Msgs[3].content[0], {
        type: 'thinking',
        thinking: 'Thought turn 2',
        signature: 'sig_turn_2',
      });
    } finally {
      await bridge.close();
      await new Promise((r) => mockAnthropic.close(r));
    }
  });

  it('routes external HTTPS providers across all 4 protocols via injected env HTTPS_PROXY CONNECT while keeping loopback providers direct', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-ext-connect-'));
    const openSockets = new Set();
    let tlsExt;
    let mockLoopback;
    let connectProxy;
    let bridge;
    try {
      const keyFile = path.join(tmpDir, 'key.pem');
      const certFile = path.join(tmpDir, 'cert.pem');
      execFileSync(
        'openssl',
        [
          'req', '-x509', '-newkey', 'rsa:2048',
          '-keyout', keyFile, '-out', certFile,
          '-days', '1', '-nodes',
          '-subj', '/CN=ext-provider.test',
          '-addext', 'subjectAltName=DNS:ext-provider.test',
        ],
        { stdio: 'ignore' }
      );
      const key = fs.readFileSync(keyFile);
      const cert = fs.readFileSync(certFile);

      const extPaths = [];
      tlsExt = https.createServer({ key, cert }, async (req, res) => {
        for await (const _chunk of req) {
          // drain request body
        }
        extPaths.push(req.url);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        if (req.url === '/v1/responses') {
          res.end(
            `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'resp-via-connect' })}\n\n` +
              `data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', output: [] } })}\n\n`
          );
        } else if (req.url === '/v1/chat/completions') {
          res.end(
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'chat-via-connect' }, finish_reason: 'stop' }] })}\n\n` +
              'data: [DONE]\n\n'
          );
        } else if (req.url === '/v1/messages') {
          res.end(
            `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 5, output_tokens: 1 } } })}\n\n` +
              `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'anth-via-connect' } })}\n\n` +
              `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n` +
              `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } })}\n\n` +
              `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`
          );
        } else if (req.url.startsWith('/v1beta/models/')) {
          res.end(
            `data: ${JSON.stringify({ candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'gem-via-connect' }] }, finishReason: 'STOP' }] })}\n\n`
          );
        } else {
          res.writeHead(404);
          res.end();
        }
      });
      await new Promise((r) => tlsExt.listen(0, '127.0.0.1', r));
      const tlsPort = tlsExt.address().port;

      let loopbackHits = 0;
      mockLoopback = http.createServer(async (req, res) => {
        for await (const _chunk of req) {
          // drain request body
        }
        loopbackHits += 1;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'loopback-direct' }, finish_reason: 'stop' }] })}\n\n` +
            'data: [DONE]\n\n'
        );
      });
      await new Promise((r) => mockLoopback.listen(0, '127.0.0.1', r));
      const loopbackPort = mockLoopback.address().port;

      const connectAuthorities = [];
      let nonConnectProxyRequests = 0;
      connectProxy = http.createServer((_req, res) => {
        nonConnectProxyRequests += 1;
        res.writeHead(405);
        res.end();
      });
      connectProxy.on('connect', (req, clientSocket, head) => {
        connectAuthorities.push(req.url);
        if (req.url !== 'ext-provider.test:443') {
          clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
          clientSocket.destroy();
          return;
        }
        const upstream = net.connect(tlsPort, '127.0.0.1', () => {
          clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (head?.length) upstream.write(head);
          upstream.pipe(clientSocket);
          clientSocket.pipe(upstream);
        });
        openSockets.add(clientSocket);
        openSockets.add(upstream);
        const cleanup = () => {
          openSockets.delete(clientSocket);
          openSockets.delete(upstream);
          clientSocket.destroy();
          upstream.destroy();
        };
        upstream.on('error', cleanup);
        clientSocket.on('error', cleanup);
        upstream.on('close', cleanup);
        clientSocket.on('close', cleanup);
      });
      await new Promise((r) => connectProxy.listen(0, '127.0.0.1', r));
      const proxyPort = connectProxy.address().port;

      const injectedEnv = { HTTPS_PROXY: `http://127.0.0.1:${proxyPort}` };
      const config = validateConfig({
        listen: '127.0.0.1:0',
        upstreamCloudEndpoint: 'https://daily-cloudcode-pa.googleapis.com',
        diagnostics: false,
        providers: {
          remote: { baseUrl: 'https://ext-provider.test' },
          local: { baseUrl: `http://127.0.0.1:${loopbackPort}` },
        },
        models: [
          { id: 'ext-resp', label: 'Ext Resp', provider: 'remote', model: 'gpt-5.4', protocol: 'responses', contextTokens: 200000, maxOutputTokens: 16384 },
          { id: 'ext-chat', label: 'Ext Chat', provider: 'remote', model: 'ds-chat', protocol: 'chat', contextTokens: 128000, maxOutputTokens: 16384 },
          { id: 'ext-anth', label: 'Ext Anth', provider: 'remote', model: 'claude-sonnet', protocol: 'anthropic', contextTokens: 200000, maxOutputTokens: 16384 },
          { id: 'ext-gem', label: 'Ext Gem', provider: 'remote', model: 'google-vertex/gemini-pro', protocol: 'gemini', contextTokens: 1000000, maxOutputTokens: 32768 },
          { id: 'local-chat', label: 'Local Chat', provider: 'local', model: 'local-m', protocol: 'chat', contextTokens: 128000, maxOutputTokens: 16384 },
        ],
      });

      bridge = await startBridgeServer({
        config,
        env: injectedEnv,
        tlsOptions: { ca: cert },
      });

      const cases = [
        ['agy-ext-ext-resp', 'resp-via-connect'],
        ['agy-ext-ext-chat', 'chat-via-connect'],
        ['agy-ext-ext-anth', 'anth-via-connect'],
        ['agy-ext-ext-gem', 'gem-via-connect'],
      ];
      for (const [modelId, expectedText] of cases) {
        const res = await httpRequest(`${bridge.url}${GENERATE_PATH}?alt=sse`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: { model: modelId, request: { contents: [{ role: 'user', parts: [{ text: 'ping' }] }] } },
        });
        assert.equal(res.status, 200, `${modelId} failed: ${res.text}`);
        assert.ok(res.text.includes(expectedText), `${modelId} missing ${expectedText}: ${res.text}`);
      }

      assert.deepEqual(connectAuthorities, [
        'ext-provider.test:443',
        'ext-provider.test:443',
        'ext-provider.test:443',
        'ext-provider.test:443',
      ]);
      assert.equal(extPaths.length, 4);

      // Loopback provider MUST bypass HTTPS_PROXY completely and stay direct.
      const localRes = await httpRequest(`${bridge.url}${GENERATE_PATH}?alt=sse`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: { model: 'agy-ext-local-chat', request: { contents: [{ role: 'user', parts: [{ text: 'ping local' }] }] } },
      });
      assert.equal(localRes.status, 200, localRes.text);
      assert.ok(localRes.text.includes('loopback-direct'));
      assert.equal(loopbackHits, 1);
      assert.equal(connectAuthorities.length, 4);
      assert.equal(nonConnectProxyRequests, 0);

      // Direct adapter calls across all 4 protocols honor injected env (CONNECT proxy & invalid proxy rejection).
      const directAdapters = [
        [generateResponses, config.models[0], 'resp-via-connect'],
        [generateChat, config.models[1], 'chat-via-connect'],
        [generateAnthropic, config.models[2], 'anth-via-connect'],
        [generateGemini, config.models[3], 'gem-via-connect'],
      ];
      for (const [fn, modelCfg, expectedText] of directAdapters) {
        const directChunks = [];
        await fn({
          provider: config.providers.remote,
          apiKey: '',
          modelConfig: modelCfg,
          request: { contents: [{ role: 'user', parts: [{ text: 'direct' }] }] },
          env: injectedEnv,
          tlsOptions: { ca: cert },
          onChunk: async (c) => directChunks.push(c),
        });
        assert.ok(
          directChunks.some((c) => c.candidates?.[0]?.content?.parts?.some((p) => p.text === expectedText)),
          `direct ${modelCfg.protocol} call missing ${expectedText}`
        );

        await assert.rejects(
          () =>
            fn({
              provider: config.providers.remote,
              apiKey: '',
              modelConfig: modelCfg,
              request: { contents: [{ role: 'user', parts: [{ text: 'bad proxy' }] }] },
              env: { HTTPS_PROXY: 'socks5://127.0.0.1:1080' },
              onChunk: async () => {},
            }),
          /Unsupported upstream proxy protocol/
        );
      }
      assert.equal(connectAuthorities.length, 8);

      // Injected NO_PROXY on startBridgeServer bypasses HTTPS_PROXY (never hits CONNECT or fails proxy validation)
      const connectBeforeNoProxy = connectAuthorities.length;
      const noProxyBridge = await startBridgeServer({
        config,
        env: { HTTPS_PROXY: 'socks5://127.0.0.1:1080', NO_PROXY: 'ext-provider.test' },
        retryDelay: 1,
        logger: { error() {} },
      });
      try {
        const noProxyRes = await httpRequest(`${noProxyBridge.url}${GENERATE_PATH}?alt=sse`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: { model: 'agy-ext-ext-resp', request: { contents: [{ role: 'user', parts: [{ text: 'bypass' }] }] } },
        });
        assert.equal(noProxyRes.status, 400);
        // Must NOT complain about socks5 proxy because NO_PROXY bypassed proxy resolution altogether!
        assert.ok(!/Unsupported upstream proxy protocol/.test(noProxyRes.text), noProxyRes.text);
        assert.equal(connectAuthorities.length, connectBeforeNoProxy);
      } finally {
        await noProxyBridge.close();
      }
    } finally {
      if (bridge) await bridge.close();
      for (const s of openSockets) s.destroy();
      if (tlsExt) {
        tlsExt.closeAllConnections();
        await new Promise((r) => tlsExt.close(r));
      }
      if (mockLoopback) {
        mockLoopback.closeAllConnections();
        await new Promise((r) => mockLoopback.close(r));
      }
      if (connectProxy) {
        connectProxy.closeAllConnections();
        await new Promise((r) => connectProxy.close(r));
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('excludes system prompt Markdown headings from diagnostics while preserving section hashes, lengths, and usage', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-diag-heading-'));
    const dataDir = path.join(tmpDir, 'data');
    const mockUpstream = http.createServer(async (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\n` +
          `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 120, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 80 } } })}\n\n` +
          'data: [DONE]\n\n'
      );
    });
    await new Promise((r) => mockUpstream.listen(0, '127.0.0.1', r));
    const config = validateConfig({
      listen: '127.0.0.1:0',
      diagnostics: true,
      providers: { local: { baseUrl: `http://127.0.0.1:${mockUpstream.address().port}` } },
      models: [{ id: 'c1', label: 'C1', provider: 'local', model: 'm1', protocol: 'chat', contextTokens: 100000, maxOutputTokens: 8192 }],
    });
    const bridge = await startBridgeServer({ config, dataDir });
    try {
      const heading = '## Confidential Project Alpha';
      const res = await httpRequest(`${bridge.url}${GENERATE_PATH}?alt=sse`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: {
          model: 'agy-ext-c1',
          request: {
            systemInstruction: { parts: [{ text: `${heading}\nInternal instruction body.` }] },
            contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
          },
        },
      });
      assert.equal(res.status, 200);
      bridge.diagnostics.flush();
      const summaryText = fs.readFileSync(path.join(dataDir, 'bridge-summary.json'), 'utf8');
      const callsText = fs.readFileSync(path.join(dataDir, 'external-calls.jsonl'), 'utf8');
      assert.ok(!summaryText.includes(heading) && !callsText.includes(heading));
      const summary = JSON.parse(summaryText);
      const endpoint = summary.endpoints.find((e) => e.path.endsWith(GENERATE_PATH));
      const firstVariant = Object.values(endpoint.systemVariants)[0];
      assert.equal(firstVariant[0].label, undefined);
      assert.equal(typeof firstVariant[0].hash, 'string');
      assert.ok(firstVariant[0].length > 0);
      assert.equal(endpoint.cache.promptTokens, 120);
      assert.equal(endpoint.cache.cachedTokens, 80);
    } finally {
      await bridge.close();
      await new Promise((r) => mockUpstream.close(r));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('records Gemini streams without a terminal finish reason as failed instead of 200 without retrying', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-gem-eof-'));
    const dataDir = path.join(tmpDir, 'data');
    let truncatedHits = 0;
    let completeHits = 0;
    const mockGemini = http.createServer(async (req, res) => {
      for await (const _ of req) { /* drain */ }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (req.url.includes('gem-truncated')) {
        truncatedHits += 1;
        res.end(`data: ${JSON.stringify({ candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'partial' }] } }] })}\n\n`);
      } else {
        completeHits += 1;
        res.end(`data: ${JSON.stringify({ candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'complete' }] }, finishReason: 'STOP' }] })}\n\n`);
      }
    });
    await new Promise((r) => mockGemini.listen(0, '127.0.0.1', r));
    const config = validateConfig({
      listen: '127.0.0.1:0',
      diagnostics: true,
      providers: { local: { baseUrl: `http://127.0.0.1:${mockGemini.address().port}` } },
      models: [
        { id: 'gem-trunc', label: 'Gem Trunc', provider: 'local', model: 'gem-truncated', protocol: 'gemini', contextTokens: 100000, maxOutputTokens: 8192 },
        { id: 'gem-ok', label: 'Gem OK', provider: 'local', model: 'gem-complete', protocol: 'gemini', contextTokens: 100000, maxOutputTokens: 8192 },
      ],
    });
    const bridge = await startBridgeServer({ config, dataDir, logger: { error() {} } });
    try {
      await assert.rejects(() =>
        httpRequest(`${bridge.url}${GENERATE_PATH}?alt=sse`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: { model: 'agy-ext-gem-trunc', request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] } },
        })
      );
      assert.equal(truncatedHits, 1);

      const okRes = await httpRequest(`${bridge.url}${GENERATE_PATH}?alt=sse`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: { model: 'agy-ext-gem-ok', request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] } },
      });
      assert.equal(okRes.status, 200);
      assert.ok(okRes.text.includes('complete'));
      assert.equal(completeHits, 1);

      bridge.diagnostics.flush();
      const lines = fs.readFileSync(path.join(dataDir, 'external-calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      const truncEntry = lines.find((l) => l.model === 'agy-ext-gem-trunc');
      const okEntry = lines.find((l) => l.model === 'agy-ext-gem-ok');
      assert.equal(truncEntry.status, 'stream-error');
      assert.equal(okEntry.status, 200);
    } finally {
      await bridge.close();
      await new Promise((r) => mockGemini.close(r));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
