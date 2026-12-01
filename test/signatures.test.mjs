import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { buildResponsesPayload, signatureFor } from '../src/adapters/responses.mjs';
import { PLACEHOLDER_SIGNATURE, SignatureStore } from '../src/signatures.mjs';

describe('SignatureStore cross-model reasoning signature isolation', () => {
  it('keeps signatures in memory, clears legacy on-disk store at startup, and degrades cleanly after restart', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-sig-'));
    try {
      const file = path.join(tmpDir, 'signatures.json');
      const scope = 'responses:magpie:gpt-5.4';
      const freshStore = new SignatureStore(file);

      const envelope = signatureFor(
        { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'read_file', arguments: '{"secret":"SYNTH-ARG-1"}' },
        [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'SYNTH-ASSIST-TEXT' }] }]
      );
      const outgoing = [
        {
          functionCall: { id: 'call_1', name: 'read_file', args: { secret: 'SYNTH-ARG-1' } },
          thoughtSignature: envelope,
        },
      ];
      freshStore.conceal(outgoing, scope);
      assert.equal(outgoing[0].thoughtSignature, PLACEHOLDER_SIGNATURE);
      assert.equal(fs.existsSync(file), false);

      // In-process replay still succeeds even when language_server omits call.id.
      const inProcessHistory = [
        {
          role: 'model',
          parts: [
            { functionCall: { name: 'read_file', args: { secret: 'SYNTH-ARG-1' } }, thoughtSignature: PLACEHOLDER_SIGNATURE },
          ],
        },
      ];
      freshStore.reveal(inProcessHistory, scope);
      assert.equal(inProcessHistory[0].parts[0].thoughtSignature, envelope);

      // Legacy on-disk signatures are loaded once for continuity, then atomically wiped to [] (0600).
      fs.writeFileSync(file, JSON.stringify([[`${scope}|id:legacy_1`, envelope]]), { mode: 0o600 });
      const migrated = new SignatureStore(file);
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      const rawDisk = fs.readFileSync(file, 'utf8');
      assert.equal(rawDisk, '[]');
      assert.ok(!rawDisk.includes('SYNTH-ARG-1') && !rawDisk.includes('SYNTH-ASSIST-TEXT'));
      const legacyHistory = [
        { role: 'model', parts: [{ functionCall: { id: 'legacy_1', name: 'read_file', args: {} }, thoughtSignature: PLACEHOLDER_SIGNATURE }] },
      ];
      migrated.reveal(legacyHistory, scope);
      assert.equal(legacyHistory[0].parts[0].thoughtSignature, envelope);

      // After restart (new empty store), missing signatures strip placeholder and degrade to synthetic call IDs.
      const restarted = new SignatureStore(file);
      const afterRestart = [
        { role: 'user', parts: [{ text: 'run tool' }] },
        { role: 'model', parts: [{ functionCall: { name: 'read_file', args: { secret: 'SYNTH-ARG-1' } }, thoughtSignature: PLACEHOLDER_SIGNATURE }] },
        { role: 'model', parts: [{ functionResponse: { name: 'read_file', response: { ok: true } } }] },
      ];
      restarted.reveal(afterRestart, scope);
      assert.equal(afterRestart[1].parts[0].thoughtSignature, undefined);
      const payload = buildResponsesPayload({ modelConfig: { model: 'gpt-5.4' }, request: { contents: afterRestart } });
      assert.equal(payload.input[1].call_id, 'call_history_1');
      assert.equal(payload.input[2].call_id, 'call_history_1');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('preserves distinct call_ids for repeated identical tool calls without call.id and isolates foreign ids', () => {
    const store = new SignatureStore(null);
    const scope = 'responses:magpie:gpt-5.4';
    const sig1 = signatureFor({ type: 'function_call', call_id: 'call_orig_1', name: 'read_file', arguments: '{"p":"a"}' }, []);
    const sig2 = signatureFor({ type: 'function_call', call_id: 'call_orig_2', name: 'read_file', arguments: '{"p":"a"}' }, []);
    const sigUnique = signatureFor({ type: 'function_call', call_id: 'call_unique', name: 'stat_file', arguments: '{"p":"b"}' }, []);

    store.conceal([{ functionCall: { id: 'call_orig_1', name: 'read_file', args: { p: 'a' } }, thoughtSignature: sig1 }], scope);
    store.conceal([{ functionCall: { id: 'call_orig_2', name: 'read_file', args: { p: 'a' } }, thoughtSignature: sig2 }], scope);
    store.conceal([{ functionCall: { id: 'call_unique', name: 'stat_file', args: { p: 'b' } }, thoughtSignature: sigUnique }], scope);

    // Repeated identical tool calls with omitted call.id must NOT collapse onto one native call_id.
    const repeatedHistory = [
      { role: 'user', parts: [{ text: 'check twice' }] },
      { role: 'model', parts: [{ functionCall: { name: 'read_file', args: { p: 'a' } }, thoughtSignature: PLACEHOLDER_SIGNATURE }] },
      { role: 'model', parts: [{ functionResponse: { name: 'read_file', response: { v: 1 } } }] },
      { role: 'model', parts: [{ functionCall: { name: 'read_file', args: { p: 'a' } }, thoughtSignature: PLACEHOLDER_SIGNATURE }] },
      { role: 'model', parts: [{ functionResponse: { name: 'read_file', response: { v: 2 } } }] },
      { role: 'model', parts: [{ functionCall: { name: 'stat_file', args: { p: 'b' } }, thoughtSignature: PLACEHOLDER_SIGNATURE }] },
      { role: 'model', parts: [{ functionResponse: { name: 'stat_file', response: { ok: true } } }] },
    ];
    store.reveal(repeatedHistory, scope);
    const payload = buildResponsesPayload({ modelConfig: { model: 'gpt-5.4' }, request: { contents: repeatedHistory } });
    const callItems = payload.input.filter((item) => item.type === 'function_call');
    const outputItems = payload.input.filter((item) => item.type === 'function_call_output');
    assert.notEqual(callItems[0].call_id, callItems[1].call_id);
    assert.equal(outputItems[0].call_id, callItems[0].call_id);
    assert.equal(outputItems[1].call_id, callItems[1].call_id);
    assert.equal(callItems[2].call_id, 'call_unique');

    // Explicit foreign call.id must NOT fall back to content digest; same-scope id still replays.
    const idHistory = [
      { role: 'model', parts: [{ functionCall: { id: 'foreign_id', name: 'stat_file', args: { p: 'b' } }, thoughtSignature: PLACEHOLDER_SIGNATURE }] },
      { role: 'model', parts: [{ functionCall: { id: 'call_orig_1', name: 'read_file', args: { p: 'a' } }, thoughtSignature: PLACEHOLDER_SIGNATURE }] },
    ];
    store.reveal(idHistory, scope);
    assert.equal(idHistory[0].parts[0].thoughtSignature, undefined);
    assert.equal(idHistory[1].parts[0].thoughtSignature, sig1);
  });

  it('keeps omitted-id historical tool call distinct from a later identical call with native id after restart', () => {
    const restarted = new SignatureStore(null);
    const scope = 'responses:magpie:gpt-5.4';
    const sigNew = signatureFor({ type: 'function_call', call_id: 'call_new_native', name: 'read_file', arguments: '{"p":"a"}' }, []);
    restarted.conceal(
      [{ functionCall: { id: 'call_new_native', name: 'read_file', args: { p: 'a' } }, thoughtSignature: sigNew }],
      scope
    );

    // Mixed history after restart: older call omits call.id, newer identical call retains native id.
    const mixedHistory = [
      { role: 'user', parts: [{ text: 'read again' }] },
      { role: 'model', parts: [{ functionCall: { name: 'read_file', args: { p: 'a' } }, thoughtSignature: PLACEHOLDER_SIGNATURE }] },
      { role: 'model', parts: [{ functionResponse: { name: 'read_file', response: { v: 'old' } } }] },
      { role: 'model', parts: [{ functionCall: { id: 'call_new_native', name: 'read_file', args: { p: 'a' } }, thoughtSignature: PLACEHOLDER_SIGNATURE }] },
      { role: 'model', parts: [{ functionResponse: { id: 'call_new_native', name: 'read_file', response: { v: 'new' } } }] },
    ];
    restarted.reveal(mixedHistory, scope);
    assert.equal(mixedHistory[1].parts[0].thoughtSignature, undefined);
    assert.equal(mixedHistory[3].parts[0].thoughtSignature, sigNew);

    const payload = buildResponsesPayload({ modelConfig: { model: 'gpt-5.4' }, request: { contents: mixedHistory } });
    const calls = payload.input.filter((item) => item.type === 'function_call');
    const outputs = payload.input.filter((item) => item.type === 'function_call_output');
    assert.equal(calls.length, 2);
    assert.equal(calls[0].call_id, 'call_history_1');
    assert.equal(outputs[0].call_id, 'call_history_1');
    assert.equal(calls[1].call_id, 'call_new_native');
    assert.equal(outputs[1].call_id, 'call_new_native');

    // Control: single omitted-id history call still replays its native id when unique in visible history.
    const singleIdless = [
      { role: 'model', parts: [{ functionCall: { name: 'read_file', args: { p: 'a' } }, thoughtSignature: PLACEHOLDER_SIGNATURE }] },
    ];
    restarted.reveal(singleIdless, scope);
    assert.equal(singleIdless[0].parts[0].thoughtSignature, sigNew);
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
