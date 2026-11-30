import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  buildSampleConfig,
  ConfigError,
  ConfigLoader,
  parseListenAddress,
  resolveApiKey,
  validateConfig,
} from '../src/config.mjs';

function makeValidRaw(overrides = {}) {
  return {
    listen: '127.0.0.1:18425',
    upstreamCloudEndpoint: 'https://daily-cloudcode-pa.googleapis.com',
    providers: {
      magpie: { baseUrl: 'http://127.0.0.1:3425' },
      remote: { baseUrl: 'https://api.example.com', apiKey: 'env:TEST_API_KEY' },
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
      },
    ],
    ...overrides,
  };
}

describe('config validation & hot-reload', () => {
  it('validates buildSampleConfig cleanly', () => {
    const sample = buildSampleConfig();
    const cfg = validateConfig(sample);
    assert.equal(cfg.listen.host, '127.0.0.1');
    assert.equal(cfg.listen.port, 18425);
    assert.equal(cfg.models.length, 4);
    assert.deepEqual(
      cfg.models.map((m) => m.protocol),
      ['responses', 'chat', 'anthropic', 'gemini']
    );
  });

  it('enforces loopback-only listen addresses', () => {
    assert.equal(parseListenAddress('127.0.0.1:18425').host, '127.0.0.1');
    assert.equal(parseListenAddress('localhost:19000').host, 'localhost');
    assert.equal(parseListenAddress('[::1]:18425').url, 'http://[::1]:18425');

    assert.throws(() => parseListenAddress('0.0.0.0:18425'), ConfigError);
    assert.throws(() => parseListenAddress('192.168.1.10:18425'), ConfigError);
    assert.throws(() => parseListenAddress('example.com:18425'), ConfigError);
    assert.throws(() => parseListenAddress('127.0.0.1:99999'), ConfigError);
  });

  it('rejects non-HTTPS non-loopback provider baseUrl and credentials in URL', () => {
    assert.throws(
      () =>
        validateConfig(
          makeValidRaw({
            providers: { bad: { baseUrl: 'http://api.example.com' } },
            models: [],
          })
        ),
      ConfigError
    );
    assert.throws(
      () =>
        validateConfig(
          makeValidRaw({
            providers: { bad: { baseUrl: 'https://user:pass@api.example.com' } },
            models: [],
          })
        ),
      ConfigError
    );
    assert.throws(
      () =>
        validateConfig(
          makeValidRaw({
            providers: { bad: { baseUrl: 'https://api.example.com?foo=bar' } },
            models: [],
          })
        ),
      ConfigError
    );
  });

  it('rejects duplicate labels, duplicate IDs, and expanded variant collisions', () => {
    const base = makeValidRaw();
    // Duplicate label (would break frontend Y8b groupsByDisplayName)
    assert.throws(
      () =>
        validateConfig({
          ...base,
          models: [
            base.models[0],
            { ...base.models[0], id: 'gpt-5.4-alt' },
          ],
        }),
      /Duplicate model label/
    );

    // Expanded variant ID collision: id "foo" with effort "high" vs id "foo-high"
    assert.throws(
      () =>
        validateConfig({
          ...base,
          models: [
            { ...base.models[0], id: 'foo', label: 'Foo', efforts: ['high'] },
            { ...base.models[0], id: 'foo-high', label: 'Foo Standalone', efforts: [] },
          ],
        }),
      /Expanded variant id collision/
    );
  });

  it('rejects maxOutputTokens >= contextTokens and invalid headers', () => {
    const base = makeValidRaw();
    assert.throws(
      () =>
        validateConfig({
          ...base,
          models: [{ ...base.models[0], contextTokens: 32768, maxOutputTokens: 32768 }],
        }),
      ConfigError
    );

    assert.throws(
      () =>
        validateConfig({
          ...base,
          providers: {
            magpie: { baseUrl: 'http://127.0.0.1:3425', headers: { 'X-Test': 'ok\r\nEvil: 1' } },
          },
          models: [],
        }),
      /control characters/
    );

    assert.throws(
      () =>
        validateConfig({
          ...base,
          providers: {
            magpie: { baseUrl: 'http://127.0.0.1:3425', headers: { Host: 'evil.example' } },
          },
          models: [],
        }),
      /hop-by-hop/
    );
  });

  it('resolves env:VAR apiKey references safely', () => {
    assert.equal(resolveApiKey('env:MY_KEY', { MY_KEY: 'sk-test-123' }), 'sk-test-123');
    assert.equal(resolveApiKey('literal-key', {}), 'literal-key');
    assert.equal(resolveApiKey('', {}), '');
    assert.throws(() => resolveApiKey('env:MISSING_KEY', {}), /MISSING_KEY/);
    assert.throws(() => resolveApiKey('env:123INVALID', {}), ConfigError);
    assert.throws(() => resolveApiKey('env:BAD_KEY', { BAD_KEY: 'sk-123\r\nX-Evil: 1' }), /control characters/);
    assert.throws(() => resolveApiKey('sk-123\n', {}), /control characters/);
    assert.throws(
      () =>
        validateConfig(
          makeValidRaw({
            providers: { magpie: { baseUrl: 'http://127.0.0.1:3425', apiKey: 'sk-bad\r\n' } },
            models: [],
          })
        ),
      /control characters/
    );
  });

  it('hot-reloads config.json and survives temporary invalid JSON without crashing', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-cfg-'));
    try {
      const cfgPath = path.join(tmpDir, 'config.json');
      fs.writeFileSync(cfgPath, JSON.stringify(makeValidRaw()), 'utf8');
      const errors = [];
      const loader = new ConfigLoader(cfgPath, {
        logger: { error: (msg) => errors.push(msg) },
      });

      const first = loader.load();
      assert.equal(first.models.length, 1);

      // Simulate mid-edit broken JSON
      fs.writeFileSync(cfgPath, '{ broken json', 'utf8');
      const kept = loader.reload({ force: true });
      assert.equal(kept.models.length, 1);
      assert.equal(errors.length, 1);

      // Write updated valid config with 2 models
      const updated = makeValidRaw();
      updated.models.push({
        id: 'claude-sonnet',
        label: 'Claude Sonnet · Magpie',
        provider: 'magpie',
        model: 'claude-sonnet-4-6',
        protocol: 'anthropic',
        contextTokens: 200000,
        maxOutputTokens: 32768,
      });
      fs.writeFileSync(cfgPath, JSON.stringify(updated), 'utf8');
      const reloaded = loader.reload({ force: true });
      assert.equal(reloaded.models.length, 2);
      assert.equal(reloaded.models[1].id, 'claude-sonnet');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
