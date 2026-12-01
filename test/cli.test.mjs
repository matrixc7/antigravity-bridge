import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const CLI_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'antigravity-bridge.mjs');

function runCli(args, env = {}) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [CLI_PATH, ...args],
      { env: { ...process.env, ...env }, timeout: 15000 },
      (error, stdout, stderr) => {
        resolve({
          code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
          stdout,
          stderr,
        });
      }
    );
  });
}

describe('CLI subcommands (init / probe / help / version)', () => {
  it('prints help and version and rejects unknown commands', async () => {
    const help = await runCli(['--help']);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /antigravity-bridge/);
    assert.match(help.stdout, /pacman-hook/);

    const ver = await runCli(['--version']);
    assert.equal(ver.code, 0);
    assert.match(ver.stdout, /^antigravity-bridge \d+\.\d+\.\d+/);

    const bad = await runCli(['nonexistent-cmd']);
    assert.equal(bad.code, 2);

    const emptyInlineUser = await runCli(['patch', '--user=']);
    assert.equal(emptyInlineUser.code, 2);
    assert.match(emptyInlineUser.stderr, /requires a value/);

    const blankUser = await runCli(['patch', '--user', '   ']);
    assert.equal(blankUser.code, 2);
    assert.match(blankUser.stderr, /requires a value/);
  });

  it('initializes config.json with 0600 mode, respects --dry-run and refuses overwrite without --force', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-cli-init-'));
    try {
      const cfgPath = path.join(tmpDir, 'cfg', 'config.json');

      const dry = await runCli(['init', '--config', cfgPath, '--dry-run']);
      assert.equal(dry.code, 0);
      assert.equal(fs.existsSync(cfgPath), false);

      const first = await runCli(['init', '--config', cfgPath]);
      assert.equal(first.code, 0);
      assert.equal(fs.statSync(cfgPath).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.dirname(cfgPath)).mode & 0o777, 0o700);

      const second = await runCli(['init', '--config', cfgPath]);
      assert.equal(second.code, 1);

      const forced = await runCli(['init', '--config', cfgPath, '--force']);
      assert.equal(forced.code, 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('probes all 4 protocols (responses / chat / anthropic / gemini) against a local mock gateway', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-cli-probe-'));
    const mockGateway = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const bodyObj = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const wantsTool = Array.isArray(bodyObj.tools) && bodyObj.tools.length > 0;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (req.url === '/v1/responses') {
        res.end(
          `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'OK' })}\n\n` +
            `data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', output: [], usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 } } })}\n\n`
        );
      } else if (req.url === '/v1/chat/completions') {
        res.end(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'OK' }, finish_reason: 'stop' }] })}\n\n` +
            `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } })}\n\n` +
            'data: [DONE]\n\n'
        );
      } else if (req.url === '/v1/messages') {
        res.end(
          `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 1 } } })}\n\n` +
            `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'OK' } })}\n\n` +
            `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n` +
            `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } })}\n\n` +
            `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`
        );
      } else if (req.url.startsWith('/v1beta/models/')) {
        const parts = wantsTool
          ? [{ functionCall: { id: 'fc_1', name: 'echo_ping', args: { message: 'ok' } } }]
          : [{ text: 'OK' }];
        res.end(
          `data: ${JSON.stringify({ candidates: [{ index: 0, content: { role: 'model', parts }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 1, totalTokenCount: 11 } })}\n\n`
        );
      } else {
        res.writeHead(404);
        res.end();
      }
    });

    await new Promise((r) => mockGateway.listen(0, '127.0.0.1', r));
    try {
      const port = mockGateway.address().port;
      const cfgPath = path.join(tmpDir, 'config.json');
      fs.writeFileSync(
        cfgPath,
        JSON.stringify({
          providers: { local: { baseUrl: `http://127.0.0.1:${port}` } },
          models: [
            { id: 'm-resp', label: 'Resp', provider: 'local', model: 'gpt-5', protocol: 'responses', contextTokens: 100000, maxOutputTokens: 8192, efforts: ['low'] },
            { id: 'm-chat', label: 'Chat', provider: 'local', model: 'ds', protocol: 'chat', contextTokens: 100000, maxOutputTokens: 8192 },
            { id: 'm-anth', label: 'Anth', provider: 'local', model: 'claude', protocol: 'anthropic', contextTokens: 100000, maxOutputTokens: 8192 },
            { id: 'm-gem', label: 'Gem', provider: 'local', model: 'google-vertex/gemini-4', protocol: 'gemini', contextTokens: 100000, maxOutputTokens: 8192 },
          ],
        }),
        'utf8'
      );

      const probeAll = await runCli(['probe', '--config', cfgPath]);
      assert.equal(probeAll.code, 0, probeAll.stdout + probeAll.stderr);
      assert.match(probeAll.stdout, /\[OK\].*agy-ext-m-resp-low/);
      assert.match(probeAll.stdout, /\[OK\].*agy-ext-m-chat/);
      assert.match(probeAll.stdout, /\[OK\].*agy-ext-m-anth/);
      assert.match(probeAll.stdout, /\[OK\].*agy-ext-m-gem/);

      const probeOne = await runCli(['probe', '--config', cfgPath, '--model', 'm-gem', '--tool-test']);
      assert.equal(probeOne.code, 0, probeOne.stdout + probeOne.stderr);
      assert.match(probeOne.stdout, /agy-ext-m-gem/);
      assert.match(probeOne.stdout, /tools=\[echo_ping\]/);

      // --tool-test MUST fail when model returns only plain text without invoking echo_ping
      const probeToolFail = await runCli(['probe', '--config', cfgPath, '--model', 'm-chat', '--tool-test']);
      assert.equal(probeToolFail.code, 1);
      assert.match(probeToolFail.stdout, /\[FAIL\].*no tool calls/);
    } finally {
      await new Promise((r) => mockGateway.close(r));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('verify reports config errors coherently in final unhealthy summary without printing healthy OK', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-cli-verify-'));
    try {
      const badCfg = path.join(tmpDir, 'bad-config.json');
      fs.writeFileSync(badCfg, '{ invalid json', 'utf8');
      const res = await runCli([
        'verify',
        '--install-dir',
        path.join(tmpDir, 'nonexistent'),
        '--backup-dir',
        path.join(tmpDir, 'bak'),
        '--config',
        badCfg,
      ]);
      assert.equal(res.code, 1);
      assert.ok(!res.stdout.includes('healthy   : OK'));
      assert.match(res.stdout, /config    : ERROR/);
      assert.match(res.stdout, /unhealthy :/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('redacts credentials from invalid config errors and upstream 401 probe failures while keeping env hints', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-cli-redact-'));
    const secretInUrl = 'sk-synth-url-secret-98765';
    const secretInEnv = 'sk-synth-env-secret-43210';
    const mock401 = http.createServer((_req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `Invalid key provided: ${secretInEnv}` } }));
    });
    await new Promise((r) => mock401.listen(0, '127.0.0.1', r));
    try {
      const badUrlCfg = path.join(tmpDir, 'bad-url.json');
      fs.writeFileSync(badUrlCfg, JSON.stringify({ providers: { p: { baseUrl: secretInUrl } }, models: [] }), 'utf8');
      const serveRes = await runCli(['serve', '--config', badUrlCfg]);
      assert.equal(serveRes.code, 2);
      assert.match(serveRes.stderr, /providers\.p\.baseUrl/);
      assert.ok(!(serveRes.stdout + serveRes.stderr).includes(secretInUrl));

      const badJsonCfg = path.join(tmpDir, 'bad-json.json');
      fs.writeFileSync(badJsonCfg, `{"providers":{"p":{"apiKey":"${secretInUrl}"`, 'utf8');
      const badJsonRes = await runCli(['serve', '--config', badJsonCfg]);
      assert.equal(badJsonRes.code, 2);
      assert.ok(!(badJsonRes.stdout + badJsonRes.stderr).includes(secretInUrl));

      const probeCfg = path.join(tmpDir, 'probe-401.json');
      fs.writeFileSync(
        probeCfg,
        JSON.stringify({
          providers: { local: { baseUrl: `http://127.0.0.1:${mock401.address().port}`, apiKey: 'env:SYNTH_PROBE_KEY' } },
          models: [{ id: 'm1', label: 'M1', provider: 'local', model: 'gpt-5', protocol: 'responses', contextTokens: 100000, maxOutputTokens: 8192 }],
        }),
        'utf8'
      );
      const probe401 = await runCli(['probe', '--config', probeCfg], { SYNTH_PROBE_KEY: secretInEnv });
      assert.equal(probe401.code, 1);
      assert.match(probe401.stdout, /HTTP 401 \(authentication_failed\)/);
      assert.ok(!(probe401.stdout + probe401.stderr).includes(secretInEnv));

      const probeMissingEnv = await runCli(['probe', '--config', probeCfg], { SYNTH_PROBE_KEY: '' });
      assert.equal(probeMissingEnv.code, 1);
      assert.match(probeMissingEnv.stdout, /SYNTH_PROBE_KEY/);
    } finally {
      await new Promise((r) => mock401.close(r));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
