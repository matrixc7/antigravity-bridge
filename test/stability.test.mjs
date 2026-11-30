import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PromptStability, systemDifference, TOOL_TTL_MS } from '../src/stability.mjs';

describe('PromptStability for OpenAI Responses cache stability', () => {
  it('maintains a stable tool superset in first-seen order and narrows allowedTools', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-stab-'));
    try {
      const file = path.join(tmpDir, 'tool-catalog.json');
      const stability = new PromptStability(file);
      const t0 = 1_700_000_000_000;

      const req1 = {
        sessionId: 'sess-1',
        tools: [
          {
            functionDeclarations: [
              { name: 'read_file', description: 'read' },
              { name: 'plan_mode', description: 'plan' },
            ],
          },
        ],
      };
      const out1 = stability.apply('magpie:gpt-5.4', req1, { now: t0 });
      assert.deepEqual(
        out1.request.tools[0].functionDeclarations.map((d) => d.name),
        ['read_file', 'plan_mode']
      );
      assert.deepEqual(out1.allowedTools, ['read_file', 'plan_mode']);
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);

      // Mode switch: plan_mode disappears and write_file appears
      const req2 = {
        sessionId: 'sess-1',
        tools: [
          {
            functionDeclarations: [
              { name: 'read_file', description: 'read' },
              { name: 'write_file', description: 'write' },
            ],
          },
        ],
      };
      const out2 = stability.apply('magpie:gpt-5.4', req2, { now: t0 + 1000 });
      // Superset keeps first-seen order!
      assert.deepEqual(
        out2.request.tools[0].functionDeclarations.map((d) => d.name),
        ['read_file', 'plan_mode', 'write_file']
      );
      // Only currently offered tools are callable!
      assert.deepEqual(out2.allowedTools, ['read_file', 'write_file']);

      // After TTL expiry, stale tool is pruned
      const out3 = stability.apply('magpie:gpt-5.4', req2, { now: t0 + TOOL_TTL_MS + 5000 });
      assert.deepEqual(
        out3.request.tools[0].functionDeclarations.map((d) => d.name),
        ['read_file', 'write_file']
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('pins initial system prompt and emits developer update on minor paragraph swaps', () => {
    const stability = new PromptStability(null);
    const sys1 = {
      parts: [
        { text: 'Paragraph A\n\nParagraph B\n\nMode: PLANNING\n\nParagraph D\n\nParagraph E' },
      ],
    };
    const sys2 = {
      parts: [
        { text: 'Paragraph A\n\nParagraph B\n\nMode: EXECUTION\n\nParagraph D\n\nParagraph E' },
      ],
    };
    const sysMassive = {
      parts: [{ text: 'Completely\n\nDifferent\n\nPrompt\n\nBody\n\nNow' }],
    };

    const r1 = stability.apply('k', { sessionId: 's1', systemInstruction: sys1 });
    assert.equal(r1.systemUpdate, undefined);
    assert.deepEqual(r1.request.systemInstruction, sys1);

    // Minor change -> keeps sys1 as base and produces developer update text
    const r2 = stability.apply('k', { sessionId: 's1', systemInstruction: sys2 });
    assert.deepEqual(r2.request.systemInstruction, sys1);
    assert.match(r2.systemUpdate, /Mode: PLANNING/);
    assert.match(r2.systemUpdate, /Mode: EXECUTION/);

    // Return to sys1 -> no update needed
    const r3 = stability.apply('k', { sessionId: 's1', systemInstruction: sys1 });
    assert.deepEqual(r3.request.systemInstruction, sys1);
    assert.equal(r3.systemUpdate, undefined);

    // Massive change (>50%) -> resets base without update
    const r4 = stability.apply('k', { sessionId: 's1', systemInstruction: sysMassive });
    assert.deepEqual(r4.request.systemInstruction, sysMassive);
    assert.equal(r4.systemUpdate, undefined);
  });

  it('computes paragraph diff boundaries accurately', () => {
    assert.deepEqual(systemDifference(['a', 'b', 'c', 'd'], ['a', 'x', 'c', 'd']), {
      removed: ['b'],
      added: ['x'],
    });
    assert.equal(systemDifference(['a', 'b'], ['x', 'y']), undefined);
  });
});
