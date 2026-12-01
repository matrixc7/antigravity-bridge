import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  injectCatalogue,
  injectExperiments,
  resolveVariant,
  SLOT_FIRST,
  SLOT_LAST,
  SlotTable,
  STANDARD_EFFORT_SUFFIX,
} from '../src/catalog.mjs';
import { validateConfig } from '../src/config.mjs';

function makeConfig(models) {
  return validateConfig({
    providers: { magpie: { baseUrl: 'http://127.0.0.1:3425' } },
    models,
  });
}

// Faithful reproduction of Antigravity frontend `eX()` filter from main.js.
function simulateFrontendFilter(clientModels, role, rolesConfig) {
  const allowed = new Set(role === 'orchestrator' ? rolesConfig.orchestrators : rolesConfig.executors);
  return clientModels.filter(
    (m) => !m.disabled && !m.isCustom && m.modelId !== undefined && allowed.has(m.modelId.replace(STANDARD_EFFORT_SUFFIX, ''))
  );
}

describe('catalog SlotTable, fetchAvailableModels & listExperiments', () => {
  it('assigns persistent 0600 slots avoiding official reserved slots and recycles inactive ones', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-slots-'));
    try {
      const file = path.join(tmpDir, 'slots.json');
      const table = new SlotTable(file, { logger: { error() {} } });

      const first = table.assign(['agy-ext-a', 'agy-ext-b'], [1200, 1201]);
      assert.equal(first['agy-ext-a'], 1202);
      assert.equal(first['agy-ext-b'], 1203);

      const mode = fs.statSync(file).mode & 0o777;
      assert.equal(mode, 0o600);

      // Persisted across reload
      const reloaded = new SlotTable(file, { logger: { error() {} } });
      const second = reloaded.assign(['agy-ext-a', 'agy-ext-b'], [1200, 1201]);
      assert.deepEqual(second, first);

      // Official catalog takes 1202 -> agy-ext-a is reassigned while agy-ext-b stays 1203
      const third = reloaded.assign(['agy-ext-a', 'agy-ext-b'], [1200, 1201, 1202]);
      assert.equal(third['agy-ext-b'], 1203);
      assert.equal(third['agy-ext-a'], 1204);

      // Exhaustion test with all slots reserved
      const allReserved = [];
      for (let i = SLOT_FIRST; i <= SLOT_LAST; i += 1) allReserved.push(i);
      assert.throws(() => reloaded.assign(['agy-ext-overflow'], allReserved), /exhausted/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('injects real physical contextTokens/maxOutputTokens (no +40000 inflation), images flag & sorts', () => {
    const cfg = makeConfig([
      {
        id: 'gpt5',
        label: 'GPT-5.4 · Magpie',
        provider: 'magpie',
        model: 'gpt-5.4',
        protocol: 'responses',
        contextTokens: 922000,
        maxOutputTokens: 128000,
        supportsImages: true,
        efforts: ['none', 'low', 'high', 'ultra'],
      },
      {
        id: 'ds',
        label: 'DeepSeek · Magpie',
        provider: 'magpie',
        model: 'deepseek-chat',
        protocol: 'chat',
        contextTokens: 128000,
        maxOutputTokens: 32768,
        supportsImages: false,
        efforts: [],
      },
    ]);

    const official = {
      models: {
        'gemini-official': {
          displayName: 'Gemini Official',
          model: 'MODEL_PLACEHOLDER_M1200',
        },
      },
      groupedModels: {
        'gemini-official': { displayName: 'Gemini Official', supportedThinkingLevels: [] },
      },
      agentModelSorts: [
        { displayName: 'Recommended', groups: [{ modelIds: ['gemini-official'] }] },
      ],
    };

    const { catalogue, variants } = injectCatalogue(official, cfg, new SlotTable(null));
    assert.equal(variants.size, 5);

    const highEntry = catalogue.models['agy-ext-gpt5-high'];
    assert.equal(highEntry.maxTokens, 922000);
    assert.equal(highEntry.maxOutputTokens, 128000);
    assert.equal(highEntry.supportsImages, true);
    assert.equal(highEntry.supportsThinking, true);
    assert.equal(catalogue.models['agy-ext-gpt5-none'].model, 'MODEL_PLACEHOLDER_M1201');
    assert.equal(catalogue.models['agy-ext-gpt5-low'].model, 'MODEL_PLACEHOLDER_M1202');
    assert.equal(highEntry.model, 'MODEL_PLACEHOLDER_M1203');
    assert.deepEqual(highEntry.quotaInfo, { remainingFraction: 1 });

    const dsEntry = catalogue.models['agy-ext-ds'];
    assert.equal(dsEntry.supportsImages, false);
    assert.equal(dsEntry.supportsThinking, false);
    assert.equal(dsEntry.maxTokens, 128000);
    assert.equal(dsEntry.maxOutputTokens, 32768);

    const group = catalogue.groupedModels['agy-ext-gpt5'];
    assert.equal(group.displayName, 'GPT-5.4 · Magpie');
    assert.deepEqual(
      group.supportedThinkingLevels.map((l) => l.thinkingSuffix),
      ['none', 'low', 'high', 'ultra']
    );
    assert.equal(catalogue.groupedModels['agy-ext-ds'], undefined);

    assert.deepEqual(catalogue.agentModelSorts[0].groups[0].modelIds, [
      'gemini-official',
      'agy-ext-gpt5-none',
      'agy-ext-gpt5-low',
      'agy-ext-gpt5-high',
      'agy-ext-gpt5-ultra',
      'agy-ext-ds',
    ]);

    assert.equal(resolveVariant('agy-ext-gpt5-ultra', cfg.models)?.effort, 'ultra');
    assert.equal(resolveVariant('gemini-official', cfg.models), undefined);
  });

  it('injects orchestrator/executor roles including extended efforts (none/ultra) matching frontend eX()', () => {
    const cfg = makeConfig([
      {
        id: 'gpt5',
        label: 'GPT-5.4 · Magpie',
        provider: 'magpie',
        model: 'gpt-5.4',
        protocol: 'responses',
        contextTokens: 922000,
        maxOutputTokens: 128000,
        efforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
        roles: ['orchestrator', 'executor'],
      },
      {
        id: 'exec-only',
        label: 'Executor Only',
        provider: 'magpie',
        model: 'm2',
        protocol: 'chat',
        contextTokens: 128000,
        maxOutputTokens: 16384,
        roles: ['executor'],
      },
      {
        id: 'chat-only',
        label: 'Chat Only',
        provider: 'magpie',
        model: 'm3',
        protocol: 'chat',
        contextTokens: 128000,
        maxOutputTokens: 16384,
        roles: [],
      },
    ]);

    const upstreamExperiments = {
      flags: [
        {
          flagId: 101,
          name: 'orchestrator-model-roles',
          stringValue: JSON.stringify({
            orchestrators: ['official-orch'],
            executors: ['official-exec'],
          }),
        },
        {
          flagId: 102,
          name: 'enable-orchestrator-model-selection',
          boolValue: false,
        },
      ],
    };

    const rewritten = injectExperiments(upstreamExperiments, cfg);
    const rolesFlag = rewritten.flags.find((f) => f.name === 'orchestrator-model-roles');
    const rolesParsed = JSON.parse(rolesFlag.stringValue);

    assert.ok(rolesParsed.orchestrators.includes('official-orch'));
    assert.ok(rolesParsed.orchestrators.includes('agy-ext-gpt5'));
    assert.ok(rolesParsed.orchestrators.includes('agy-ext-gpt5-none'));
    assert.ok(rolesParsed.orchestrators.includes('agy-ext-gpt5-ultra'));
    assert.ok(!rolesParsed.orchestrators.includes('agy-ext-exec-only'));
    assert.ok(!rolesParsed.orchestrators.includes('agy-ext-chat-only'));

    assert.ok(rolesParsed.executors.includes('agy-ext-exec-only'));
    assert.ok(!rolesParsed.executors.includes('agy-ext-chat-only'));

    const enableFlag = rewritten.flags.find((f) => f.name === 'enable-orchestrator-model-selection');
    assert.equal(enableFlag.boolValue, true);

    // Simulate Antigravity frontend `eX()` against ALL 7 effort variants!
    const allVariants = ['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].map((e) => ({
      modelId: `agy-ext-gpt5-${e}`,
      disabled: false,
      isCustom: false,
    }));
    const visibleOrch = simulateFrontendFilter(allVariants, 'orchestrator', rolesParsed);
    assert.equal(visibleOrch.length, 7);
  });

  it('creates orchestrator-model-roles flag when absent upstream', () => {
    const cfg = makeConfig([
      {
        id: 'claude',
        label: 'Claude',
        provider: 'magpie',
        model: 'claude-sonnet-4-6',
        protocol: 'anthropic',
        contextTokens: 200000,
        maxOutputTokens: 32768,
        roles: ['orchestrator'],
      },
    ]);
    const rewritten = injectExperiments({ flags: [] }, cfg);
    const flag = rewritten.flags.find((f) => f.name === 'orchestrator-model-roles');
    assert.ok(flag);
    assert.deepEqual(JSON.parse(flag.stringValue), {
      orchestrators: ['agy-ext-claude'],
      executors: [],
    });
  });

  it('does not publish unpersisted slots after a transient slot-file write failure', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-slot-fail-'));
    const dataDir = path.join(tmpDir, 'data');
    fs.mkdirSync(dataDir, { mode: 0o700 });
    const file = path.join(dataDir, 'slots.json');
    try {
      const table = new SlotTable(file, { logger: { error() {} } });
      fs.chmodSync(dataDir, 0o500);
      assert.throws(() => table.assign(['agy-ext-alpha'], []), /EACCES|EPERM/);
      assert.equal(fs.existsSync(file), false);

      fs.chmodSync(dataDir, 0o700);
      const assigned = table.assign(['agy-ext-alpha'], []);
      assert.equal(assigned['agy-ext-alpha'], SLOT_FIRST);
      assert.equal(fs.existsSync(file), true);
      assert.equal(new SlotTable(file, { logger: { error() {} } }).assign(['agy-ext-alpha'], [])['agy-ext-alpha'], SLOT_FIRST);
    } finally {
      try { fs.chmodSync(dataDir, 0o700); } catch {}
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
