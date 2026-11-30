import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PLACEHOLDER_SIGNATURE, SignatureStore } from '../src/signatures.mjs';

describe('SignatureStore cross-model reasoning signature isolation', () => {
  it('conceals and reveals functionCall signatures by id or content hash and persists 0600', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-sig-'));
    try {
      const file = path.join(tmpDir, 'signatures.json');
      const store = new SignatureStore(file);
      const scope = 'responses:magpie:gpt-5.4';

      const outgoing = [
        {
          functionCall: { id: 'call_1', name: 'read_file', args: { path: '/tmp/a.txt' } },
          thoughtSignature: 'opaque-provider-sig-123',
        },
      ];
      store.conceal(outgoing, scope);
      assert.equal(outgoing[0].thoughtSignature, PLACEHOLDER_SIGNATURE);
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);

      // Reload from disk and reveal even when language_server strips call.id
      const reloaded = new SignatureStore(file);
      const historyWithoutId = [
        {
          role: 'model',
          parts: [
            {
              functionCall: { name: 'read_file', args: { path: '/tmp/a.txt' } },
              thoughtSignature: PLACEHOLDER_SIGNATURE,
            },
          ],
        },
      ];
      reloaded.reveal(historyWithoutId, scope);
      assert.equal(historyWithoutId[0].parts[0].thoughtSignature, 'opaque-provider-sig-123');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('isolates signatures across providers and sanitizes foreign signatures for Gemini passthrough', () => {
    const store = new SignatureStore(null);
    const anthScope = 'anthropic:magpie:claude-sonnet-4-6';
    const gemScope = 'gemini:magpie:google-vertex/gemini-4-argon';

    const outParts = [
      {
        functionCall: { id: 'toolu_1', name: 'run_cmd', args: { cmd: 'ls' } },
        thoughtSignature: 'anth-secret-sig',
      },
      {
        text: 'internal reasoning step',
        thought: true,
        thoughtSignature: 'anth-thought-sig',
      },
    ];
    store.conceal(outParts, anthScope);
    assert.equal(outParts[0].thoughtSignature, PLACEHOLDER_SIGNATURE);
    assert.equal(outParts[1].thoughtSignature, PLACEHOLDER_SIGNATURE);

    // Switching to external Gemini: Anthropic's signature must NOT be leaked to Gemini;
    // placeholder stays `skip_thought_signature_validator`, and an official Google signature
    // in the same conversation is also replaced with `skip_thought_signature_validator`.
    const mixedHistory = [
      {
        role: 'model',
        parts: [
          {
            functionCall: { id: 'toolu_1', name: 'run_cmd', args: { cmd: 'ls' } },
            thoughtSignature: PLACEHOLDER_SIGNATURE,
          },
        ],
      },
      {
        role: 'model',
        parts: [
          {
            functionCall: { id: 'official_1', name: 'search', args: { q: 'foo' } },
            thoughtSignature: 'google-official-cloud-code-sig',
          },
        ],
      },
    ];
    store.reveal(mixedHistory, gemScope, { replaceForeignWithPlaceholder: true });
    assert.equal(mixedHistory[0].parts[0].thoughtSignature, PLACEHOLDER_SIGNATURE);
    assert.equal(mixedHistory[1].parts[0].thoughtSignature, PLACEHOLDER_SIGNATURE);

    // Switching back to Anthropic restores the original Anthropic signature.
    const anthHistory = [
      {
        role: 'model',
        parts: [
          {
            functionCall: { id: 'toolu_1', name: 'run_cmd', args: { cmd: 'ls' } },
            thoughtSignature: PLACEHOLDER_SIGNATURE,
          },
        ],
      },
    ];
    store.reveal(anthHistory, anthScope);
    assert.equal(anthHistory[0].parts[0].thoughtSignature, 'anth-secret-sig');
  });

  it('evicts least-recently-used entries beyond maxEntries', () => {
    const store = new SignatureStore(null, { maxEntries: 2 });
    store.conceal([{ text: 'a', thought: true, thoughtSignature: 'sig-a' }], 's');
    store.conceal([{ text: 'b', thought: true, thoughtSignature: 'sig-b' }], 's');
    // Touch 'a' so 'b' becomes LRU
    const checkA = [{ role: 'model', parts: [{ text: 'a', thought: true, thoughtSignature: PLACEHOLDER_SIGNATURE }] }];
    store.reveal(checkA, 's');
    assert.equal(checkA[0].parts[0].thoughtSignature, 'sig-a');

    // Insert 'c' -> evicts 'b'
    store.conceal([{ text: 'c', thought: true, thoughtSignature: 'sig-c' }], 's');
    const checkB = [{ role: 'model', parts: [{ text: 'b', thought: true, thoughtSignature: PLACEHOLDER_SIGNATURE }] }];
    store.reveal(checkB, 's');
    assert.equal(checkB[0].parts[0].thoughtSignature, undefined);
  });

  it('prevents collisions across empty-text non-tool thinking turns for both merged and split history parts', () => {
    const store = new SignatureStore(null);
    const scope = 'anthropic:magpie:claude-sonnet-4-6';

    const turn1SigPart = [{ text: '', thought: true, thoughtSignature: 'sig-turn-1' }];
    store.conceal(turn1SigPart, scope, {
      turnThoughtText: 'Thought from turn 1',
      turnAssistantText: 'Reply from turn 1',
    });
    assert.equal(turn1SigPart[0].thoughtSignature, PLACEHOLDER_SIGNATURE);

    const turn2SigPart = [{ text: '', thought: true, thoughtSignature: 'sig-turn-2' }];
    store.conceal(turn2SigPart, scope, {
      turnThoughtText: 'Thought from turn 2',
      turnAssistantText: 'Reply from turn 2',
    });

    // Redacted-thinking-only turn (no plaintext thought, only assistant reply)
    const turn3Redacted = [{ text: '', thought: true, thoughtSignature: 'sig-turn-3-redacted' }];
    store.conceal(turn3Redacted, scope, {
      turnThoughtText: '',
      turnAssistantText: 'Redacted turn reply',
    });

    // Case 1: language_server merges adjacent thought chunks into a single part
    const mergedHistory = [
      {
        role: 'model',
        parts: [{ text: 'Thought from turn 1', thought: true, thoughtSignature: PLACEHOLDER_SIGNATURE }],
      },
      {
        role: 'model',
        parts: [{ text: 'Thought from turn 2', thought: true, thoughtSignature: PLACEHOLDER_SIGNATURE }],
      },
    ];
    store.reveal(mergedHistory, scope);
    assert.equal(mergedHistory[0].parts[0].thoughtSignature, 'sig-turn-1');
    assert.equal(mergedHistory[1].parts[0].thoughtSignature, 'sig-turn-2');

    // Case 2: language_server keeps streamed thought text and trailing signature part separate
    const splitHistory = [
      {
        role: 'model',
        parts: [
          { text: 'Thought from turn 1', thought: true },
          { text: '', thought: true, thoughtSignature: PLACEHOLDER_SIGNATURE },
          { text: 'Reply from turn 1' },
        ],
      },
      {
        role: 'model',
        parts: [
          { text: '', thought: true, thoughtSignature: PLACEHOLDER_SIGNATURE },
          { text: 'Redacted turn reply' },
        ],
      },
    ];
    store.reveal(splitHistory, scope);
    assert.equal(splitHistory[0].parts[1].thoughtSignature, 'sig-turn-1');
    assert.equal(splitHistory[1].parts[0].thoughtSignature, 'sig-turn-3-redacted');
  });
});
