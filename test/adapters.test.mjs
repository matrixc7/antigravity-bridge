import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';
import {
  ANTHROPIC_VERSION,
  buildAnthropicPayload,
  generateAnthropic,
  hasUnsignedActiveToolLoop,
} from '../src/adapters/anthropic.mjs';
import { buildChatPayload, generateChat } from '../src/adapters/chat.mjs';
import {
  buildGeminiEndpoint,
  buildGeminiPayload,
  generateGemini,
} from '../src/adapters/gemini.mjs';
import {
  buildResponsesPayload,
  generateResponses,
  signatureFrom,
} from '../src/adapters/responses.mjs';

function sseResponse(lines, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    body: Readable.from([Buffer.from(lines.join('\n') + '\n', 'utf8')]),
    async text() {
      return lines.join('\n');
    },
  };
}

describe('Four native protocol adapters (responses / chat / anthropic / gemini)', () => {
  it('Responses adapter builds PromptStability payload, parses reasoning/tools/usage & replays encrypted_content', async () => {
    const provider = { baseUrl: 'http://127.0.0.1:3425', headers: {} };
    const modelConfig = {
      id: 'gpt5',
      model: 'gpt-5.4',
      protocol: 'responses',
      parallelToolCalls: false,
      promptStability: true,
    };
    const request = {
      systemInstruction: { parts: [{ text: 'You are helpful.' }] },
      contents: [{ role: 'user', parts: [{ text: 'Read main.js' }] }],
      tools: [
        {
          functionDeclarations: [
            { name: 'read_file', description: 'Read file', parameters: { type: 'OBJECT', properties: { p: { type: 'STRING' } } } },
            { name: 'plan_mode', description: 'Plan mode', parameters: { type: 'OBJECT', properties: {} } },
          ],
        },
      ],
    };

    let capturedUrl;
    let capturedHeaders;
    let capturedBody;
    const chunks = [];

    const outcome = await generateResponses({
      provider,
      apiKey: 'sk-demo',
      modelConfig,
      request,
      reasoningEffort: 'ultra',
      cache: {
        key: 'agy-bridge-cache-1',
        session: 'agy-bridge-sess-1',
        allowedTools: ['read_file'],
        systemUpdate: 'Mode switched to execution.',
      },
      onChunk: async (c) => chunks.push(c),
      fetch: async (url, init) => {
        capturedUrl = url;
        capturedHeaders = init.headers;
        capturedBody = JSON.parse(init.body);
        return sseResponse([
          `data: ${JSON.stringify({ type: 'response.reasoning_summary_text.delta', delta: 'Inspecting file' })}\n`,
          `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'Let me read it.' })}\n`,
          `data: ${JSON.stringify({
            type: 'response.completed',
            response: {
              status: 'completed',
              output: [
                { type: 'reasoning', id: 'rs_1', encrypted_content: 'enc_blob_xyz', summary: [] },
                { type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: 'Let me read it.' }] },
                { type: 'function_call', id: 'fc_1', call_id: 'call_42', name: 'read_file', arguments: '{"p":"main.js"}' },
              ],
              usage: {
                input_tokens: 1000,
                output_tokens: 80,
                total_tokens: 1080,
                input_tokens_details: { cached_tokens: 800, cache_write_tokens: 50 },
                output_tokens_details: { reasoning_tokens: 40 },
              },
            },
          })}\n`,
        ]);
      },
    });

    assert.equal(capturedUrl, 'http://127.0.0.1:3425/v1/responses');
    assert.equal(capturedHeaders.authorization, 'Bearer sk-demo');
    assert.equal(capturedHeaders['session-id'], 'agy-bridge-sess-1');
    assert.equal(capturedBody.store, false);
    assert.equal(capturedBody.parallel_tool_calls, false);
    assert.deepEqual(capturedBody.include, ['reasoning.encrypted_content']);
    assert.deepEqual(capturedBody.reasoning, { effort: 'ultra', summary: 'auto' });
    assert.equal(capturedBody.prompt_cache_key, 'agy-bridge-cache-1');
    assert.deepEqual(capturedBody.tool_choice, {
      type: 'allowed_tools',
      mode: 'auto',
      tools: [{ type: 'function', name: 'read_file' }],
    });
    assert.deepEqual(capturedBody.input.at(-1), {
      role: 'developer',
      content: 'Mode switched to execution.',
    });
    assert.equal(outcome.cacheWriteTokens, 50);

    // Check emitted Gemini chunks
    assert.equal(chunks[0].candidates[0].content.parts[0].thought, true);
    assert.equal(chunks[1].candidates[0].content.parts[0].text, 'Let me read it.');
    const toolPart = chunks[2].candidates[0].content.parts[0];
    assert.equal(toolPart.functionCall.id, 'call_42');
    assert.equal(toolPart.functionCall.name, 'read_file');
    assert.ok(signatureFrom(toolPart.thoughtSignature));
    assert.equal(chunks[3].usageMetadata.promptTokenCount, 1000);
    assert.equal(chunks[3].usageMetadata.cachedContentTokenCount, 800);
    assert.equal(chunks[3].usageMetadata.thoughtsTokenCount, 40);

    // Turn 2 replay: encrypted reasoning + original message + function_call + function_call_output
    const turn2Payload = buildResponsesPayload({
      modelConfig,
      reasoningEffort: 'ultra',
      request: {
        contents: [
          { role: 'user', parts: [{ text: 'Read main.js' }] },
          {
            role: 'model',
            parts: [
              { text: 'Let me read it.' },
              {
                functionCall: { name: 'read_file', args: { p: 'main.js' } }, // dropped id!
                thoughtSignature: toolPart.thoughtSignature,
              },
            ],
          },
          {
            role: 'model',
            parts: [{ functionResponse: { name: 'read_file', response: { body: 'console.log(1)' } } }],
          },
        ],
      },
    });
    assert.equal(turn2Payload.input[1].type, 'reasoning');
    assert.equal(turn2Payload.input[1].encrypted_content, 'enc_blob_xyz');
    assert.equal(turn2Payload.input[2].type, 'message');
    assert.equal(turn2Payload.input[3].type, 'function_call');
    assert.equal(turn2Payload.input[3].call_id, 'call_42');
    assert.equal(turn2Payload.input[4].type, 'function_call_output');
    assert.equal(turn2Payload.input[4].call_id, 'call_42');
  });

  it('Chat Completions adapter sets include_usage, parallel_tool_calls=false, streams reasoning & tool calls', async () => {
    const provider = { baseUrl: 'http://127.0.0.1:3425', headers: {} };
    const modelConfig = {
      id: 'ds',
      model: 'deepseek-reasoner',
      protocol: 'chat',
      parallelToolCalls: false,
      sendReasoningHistory: true,
    };

    const payload = buildChatPayload({
      modelConfig,
      reasoningEffort: 'high',
      request: {
        contents: [
          { role: 'user', parts: [{ text: 'hi' }] },
          { role: 'model', parts: [{ text: 'step1', thought: true }, { text: 'hello' }] },
          { role: 'user', parts: [{ text: 'call tool' }] },
        ],
        tools: [{ functionDeclarations: [{ name: 'ping', parameters: { type: 'OBJECT', properties: {} } }] }],
      },
    });
    assert.deepEqual(payload.stream_options, { include_usage: true });
    assert.equal(payload.reasoning_effort, 'high');
    assert.equal(payload.parallel_tool_calls, false);
    assert.equal(payload.messages[1].reasoning_content, 'step1');

    const chunks = [];
    await generateChat({
      provider,
      apiKey: '',
      modelConfig,
      reasoningEffort: 'high',
      request: { contents: [{ role: 'user', parts: [{ text: 'call tool' }] }] },
      onChunk: async (c) => chunks.push(c),
      fetch: async () =>
        sseResponse([
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: 'thinking...' } }] })}\n`,
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'tc_1', function: { name: 'ping', arguments: '{"a":' } }] } }] })}\n`,
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '1}' } }] }, finish_reason: 'tool_calls' }] })}\n`,
          `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 500, completion_tokens: 20, total_tokens: 520, prompt_tokens_details: { cached_tokens: 300 } } })}\n`,
          'data: [DONE]\n',
        ]),
    });

    assert.equal(chunks[0].candidates[0].content.parts[0].thought, true);
    assert.equal(chunks[0].candidates[0].content.parts[0].text, 'thinking...');
    assert.deepEqual(chunks[1].candidates[0].content.parts[0].functionCall, {
      id: 'tc_1',
      name: 'ping',
      args: { a: 1 },
    });
    assert.equal(chunks[1].candidates[0].finishReason, 'STOP');
    assert.equal(chunks[2].usageMetadata.promptTokenCount, 500);
    assert.equal(chunks[2].usageMetadata.cachedContentTokenCount, 300);
  });

  it('Anthropic adapter sets cache_control breakpoints, sums usage accurately & round-trips signed thinking blocks', async () => {
    const provider = { baseUrl: 'http://127.0.0.1:3425', authMode: 'x-api-key', headers: {} };
    const modelConfig = {
      id: 'claude',
      model: 'claude-sonnet-4-6',
      protocol: 'anthropic',
      maxOutputTokens: 32768,
      parallelToolCalls: false,
    };

    let capturedHeaders;
    let capturedBody;
    const chunks = [];

    const outcome = await generateAnthropic({
      provider,
      apiKey: 'sk-ant-demo',
      modelConfig,
      reasoningEffort: 'medium',
      request: {
        systemInstruction: { parts: [{ text: 'Sys part 1' }, { text: 'Sys part 2' }] },
        contents: [{ role: 'user', parts: [{ text: 'Check repo' }] }],
        tools: [
          {
            functionDeclarations: [
              { name: 'list_dir', description: 'List files', parameters: { type: 'OBJECT', properties: { dir: { type: 'STRING' } } } },
            ],
          },
        ],
      },
      onChunk: async (c) => chunks.push(c),
      fetch: async (_url, init) => {
        capturedHeaders = init.headers;
        capturedBody = JSON.parse(init.body);
        return sseResponse([
          `event: message_start\ndata: ${JSON.stringify({
            type: 'message_start',
            message: {
              usage: {
                input_tokens: 120,
                cache_read_input_tokens: 4000,
                cache_creation_input_tokens: 300,
                output_tokens: 1,
              },
            },
          })}\n`,
          `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } })}\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Let me check.' } })}\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig_abc123' } })}\n`,
          `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n`,
          `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_9', name: 'list_dir' } })}\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"dir":"."}' } })}\n`,
          `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 1 })}\n`,
          `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 75 } })}\n`,
          `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n`,
        ]);
      },
    });

    assert.equal(capturedHeaders['anthropic-version'], ANTHROPIC_VERSION);
    assert.equal(capturedHeaders['x-api-key'], 'sk-ant-demo');
    // Verify 3 cache_control breakpoints: system tail, tools tail, history tail
    assert.deepEqual(capturedBody.system[1].cache_control, { type: 'ephemeral' });
    assert.deepEqual(capturedBody.tools[0].cache_control, { type: 'ephemeral' });
    assert.deepEqual(capturedBody.messages[0].content[0].cache_control, { type: 'ephemeral' });
    assert.equal(capturedBody.thinking.type, 'enabled');
    assert.ok(capturedBody.max_tokens > capturedBody.thinking.budget_tokens);
    assert.equal(capturedBody.tool_choice.disable_parallel_tool_use, true);

    // Verify usage sum: 120 + 4000 + 300 = 4420 (CRITICAL for uipatch telemetry!)
    const usageChunk = chunks.find((c) => c.usageMetadata);
    assert.equal(usageChunk.usageMetadata.promptTokenCount, 4420);
    assert.equal(usageChunk.usageMetadata.cachedContentTokenCount, 4000);
    assert.equal(usageChunk.usageMetadata.candidatesTokenCount, 75);
    assert.equal(usageChunk.usageMetadata.totalTokenCount, 4495);
    assert.equal(outcome.cacheWriteTokens, 300);

    // Verify signed thinking block replay on turn 2 (even with functionResponse in role="model")
    const toolChunk = chunks.find((c) => c.candidates?.[0]?.content?.parts?.[0]?.functionCall);
    const toolPart = toolChunk.candidates[0].content.parts[0];
    assert.ok(toolPart.thoughtSignature);

    const turn2 = buildAnthropicPayload({
      modelConfig,
      reasoningEffort: 'medium',
      request: {
        contents: [
          { role: 'user', parts: [{ text: 'Check repo' }] },
          {
            role: 'model',
            parts: [
              { text: 'unsigned thought should be skipped', thought: true },
              toolPart,
            ],
          },
          {
            role: 'model',
            parts: [
              {
                functionResponse: {
                  name: 'list_dir',
                  response: { files: ['a.js'] },
                  parts: [{ inlineData: { mimeType: 'image/png', data: 'AAAA' } }],
                },
              },
            ],
          },
        ],
      },
    });
    assert.equal(turn2.messages[1].role, 'assistant');
    assert.deepEqual(turn2.messages[1].content[0], {
      type: 'thinking',
      thinking: 'Let me check.',
      signature: 'sig_abc123',
    });
    assert.equal(turn2.messages[1].content[1].type, 'tool_use');
    assert.equal(turn2.messages[2].role, 'user');
    assert.equal(turn2.messages[2].content[0].type, 'tool_result');
    assert.equal(turn2.messages[2].content[0].tool_use_id, 'toolu_9');
    assert.equal(turn2.messages[2].content[0].content[1].type, 'image');
    assert.deepEqual(turn2.messages[2].content[0].cache_control, { type: 'ephemeral' });
  });

  it('Gemini passthrough preserves slashes in model name, strips sessionId & configures thinkingConfig cleanly', async () => {
    const endpoint = buildGeminiEndpoint('http://127.0.0.1:3425', 'google-vertex/gemini-4-argon');
    assert.equal(
      endpoint,
      'http://127.0.0.1:3425/v1beta/models/google-vertex/gemini-4-argon:streamGenerateContent?alt=sse'
    );

    const payload = buildGeminiPayload({
      modelConfig: { model: 'google-vertex/gemini-4-argon' },
      reasoningEffort: 'high',
      request: {
        sessionId: 'cloud-code-only-session',
        contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
        generationConfig: { thinkingConfig: { thinkingBudget: 1024 } },
      },
    });
    assert.equal(payload.sessionId, undefined);
    assert.deepEqual(payload.generationConfig.thinkingConfig, {
      includeThoughts: true,
      thinkingLevel: 'HIGH',
    });
    assert.equal(payload.generationConfig.thinkingConfig.thinkingBudget, undefined);

    const chunks = [];
    let capturedHeaders;
    await generateGemini({
      provider: { baseUrl: 'http://127.0.0.1:3425', authMode: 'auto', headers: {} },
      apiKey: 'AIza-demo',
      modelConfig: { model: 'google-vertex/gemini-4-argon' },
      reasoningEffort: 'low',
      request: { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] },
      onChunk: async (c) => chunks.push(c),
      fetch: async (_url, init) => {
        capturedHeaders = init.headers;
        return sseResponse([
          `data: ${JSON.stringify({ candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Hi!' }] }, finishReason: 'STOP' }] })}\n`,
        ]);
      },
    });
    assert.equal(capturedHeaders['x-goog-api-key'], 'AIza-demo');
    assert.equal(chunks.length, 1);
    assert.equal(chunks[0].candidates[0].content.parts[0].text, 'Hi!');
  });

  it('Responses adapter falls back to message text inside response.completed when no delta events were sent', async () => {
    const chunks = [];
    await generateResponses({
      provider: { baseUrl: 'http://127.0.0.1:3425', headers: {} },
      apiKey: '',
      modelConfig: { id: 'm', model: 'gpt-5.4', protocol: 'responses', parallelToolCalls: false },
      request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
      onChunk: async (c) => chunks.push(c),
      fetch: async () =>
        sseResponse([
          `data: ${JSON.stringify({
            type: 'response.completed',
            response: {
              status: 'completed',
              output: [
                { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'non-delta reply' }] },
              ],
            },
          })}\n`,
        ]),
    });
    assert.equal(chunks[0].candidates[0].content.parts[0].text, 'non-delta reply');
    assert.equal(chunks[0].candidates[0].finishReason, 'STOP');
  });

  it('Responses adapter assembles streamed function_call items when response.completed omits output and falls back to summary_text', async () => {
    const chunks = [];
    await generateResponses({
      provider: { baseUrl: 'http://127.0.0.1:3425', headers: {} },
      apiKey: '',
      modelConfig: { id: 'm', model: 'gpt-5.4', protocol: 'responses', parallelToolCalls: false },
      request: { contents: [{ role: 'user', parts: [{ text: 'call tool' }] }] },
      onChunk: async (c) => chunks.push(c),
      fetch: async () =>
        sseResponse([
          `data: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'rs_1', summary: [] } })}\n`,
          `data: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', id: 'rs_1', encrypted_content: 'enc_stream_1', summary: [{ type: 'summary_text', text: 'thought summary' }] } })}\n`,
          `data: ${JSON.stringify({ type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', id: 'fc_1', call_id: 'call_stream_1', name: 'ping', arguments: '' } })}\n`,
          `data: ${JSON.stringify({ type: 'response.function_call_arguments.delta', output_index: 1, item_id: 'fc_1', delta: '{"k":' })}\n`,
          `data: ${JSON.stringify({ type: 'response.function_call_arguments.delta', output_index: 1, item_id: 'fc_1', delta: '"v"}' })}\n`,
          `data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', output: [] } })}\n`,
        ]),
    });
    const parts = chunks[0].candidates[0].content.parts;
    assert.deepEqual(parts[0], { text: 'thought summary', thought: true });
    assert.equal(parts[1].functionCall.id, 'call_stream_1');
    assert.equal(parts[1].functionCall.name, 'ping');
    assert.deepEqual(parts[1].functionCall.args, { k: 'v' });
    const sigMeta = signatureFrom(parts[1].thoughtSignature);
    assert.equal(sigMeta.prefix[0].encrypted_content, 'enc_stream_1');
  });

  it('Chat Completions adapter deduplicates repeated tool call id/name chunks and supports prompt_cache_hit_tokens', async () => {
    const chunks = [];
    await generateChat({
      provider: { baseUrl: 'http://127.0.0.1:3425', headers: {} },
      apiKey: '',
      modelConfig: { id: 'ds', model: 'deepseek-reasoner', protocol: 'chat' },
      request: { contents: [{ role: 'user', parts: [{ text: 'call tool' }] }] },
      onChunk: async (c) => chunks.push(c),
      fetch: async () =>
        sseResponse([
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_dup', function: { name: 'ping', arguments: '{"a":' } }] } }] })}\n`,
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_dup', function: { name: 'ping', arguments: '1}' } }] }, finish_reason: 'tool_calls' }] })}\n`,
          `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 400, completion_tokens: 25, prompt_cache_hit_tokens: 320 } })}\n`,
          'data: [DONE]\n',
        ]),
    });
    assert.deepEqual(chunks[0].candidates[0].content.parts[0].functionCall, {
      id: 'call_dup',
      name: 'ping',
      args: { a: 1 },
    });
    assert.equal(chunks[1].usageMetadata.promptTokenCount, 400);
    assert.equal(chunks[1].usageMetadata.cachedContentTokenCount, 320);
  });

  it('Anthropic adapter guards thinking on forced tool_choice & unsigned mid-loop switches, orders merged thinking first, avoids empty tool_result text & preserves usage', async () => {
    const modelConfig = {
      id: 'claude',
      model: 'claude-sonnet-4-6',
      protocol: 'anthropic',
      maxOutputTokens: 32768,
      parallelToolCalls: false,
    };

    // 1. Forced tool_choice ANY must disable thinking
    const forcedAny = buildAnthropicPayload({
      modelConfig,
      reasoningEffort: 'high',
      request: {
        contents: [{ role: 'user', parts: [{ text: 'call tool' }] }],
        tools: [{ functionDeclarations: [{ name: 't', parameters: { type: 'OBJECT' } }] }],
        toolConfig: { functionCallingConfig: { mode: 'ANY' } },
      },
    });
    assert.equal(forcedAny.tool_choice.type, 'any');
    assert.equal(forcedAny.thinking, undefined);

    // 2. Mid-tool-loop switch from unsigned model must disable thinking for continuation turn
    //    AND omit empty `{ type: 'text', text: '' }` in multimodal tool_result
    const midLoopSwitch = buildAnthropicPayload({
      modelConfig,
      reasoningEffort: 'high',
      request: {
        contents: [
          { role: 'user', parts: [{ text: 'check screenshot' }] },
          { role: 'model', parts: [{ functionCall: { id: 'c1', name: 'snap', args: {} } }] },
          {
            role: 'model',
            parts: [
              {
                functionResponse: {
                  id: 'c1',
                  name: 'snap',
                  response: '',
                  parts: [{ inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } }],
                },
              },
            ],
          },
        ],
      },
    });
    assert.equal(midLoopSwitch.thinking, undefined);
    assert.deepEqual(midLoopSwitch.messages[2].content[0].content, [
      {
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' },
      },
    ]);

    // 3. Consecutive model items merged into one assistant message place thinking FIRST
    const encodedSig = Buffer.from(
      'agy-anthropic-thinking-v1:' + JSON.stringify([{ type: 'thinking', thinking: 'plan', signature: 'sig_1' }])
    ).toString('base64');
    const mergedModel = buildAnthropicPayload({
      modelConfig,
      reasoningEffort: 'medium',
      request: {
        contents: [
          { role: 'user', parts: [{ text: 'run' }] },
          { role: 'model', parts: [{ text: 'Running tool.' }] },
          {
            role: 'model',
            parts: [{ functionCall: { id: 'toolu_1', name: 'run', args: {} }, thoughtSignature: encodedSig }],
          },
          { role: 'model', parts: [{ functionResponse: { id: 'toolu_1', name: 'run', response: { ok: true } } }] },
        ],
      },
    });
    assert.equal(mergedModel.messages[1].content[0].type, 'thinking');
    assert.equal(mergedModel.messages[1].content[1].type, 'text');
    assert.equal(mergedModel.messages[1].content[2].type, 'tool_use');
    assert.equal(mergedModel.thinking?.type, 'enabled');

    // 4. Zero-filled message_delta.usage must NOT overwrite message_start.usage counts
    const chunks = [];
    await generateAnthropic({
      provider: { baseUrl: 'http://127.0.0.1:3425', headers: {} },
      apiKey: '',
      modelConfig,
      request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
      onChunk: async (c) => chunks.push(c),
      fetch: async () =>
        sseResponse([
          `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 500, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50, output_tokens: 1 } } })}\n`,
          `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'ok' } })}\n`,
          `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n`,
          `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 20 } })}\n`,
          `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n`,
        ]),
    });
    const usage = chunks.find((c) => c.usageMetadata)?.usageMetadata;
    assert.equal(usage.promptTokenCount, 1550);
    assert.equal(usage.cachedContentTokenCount, 1000);
    assert.equal(usage.candidatesTokenCount, 20);
  });

  it('Anthropic adapter walks the entire unbroken active tool-use loop when guarding extended thinking', () => {
    const modelConfig = {
      id: 'claude',
      model: 'claude-sonnet-4-6',
      protocol: 'anthropic',
      maxOutputTokens: 32768,
      parallelToolCalls: false,
    };

    const signedThinking = (sig) =>
      Buffer.from(
        'agy-anthropic-thinking-v1:' + JSON.stringify([{ type: 'thinking', thinking: `plan-${sig}`, signature: sig }])
      ).toString('base64');
    const redactedThinking = (data) =>
      Buffer.from(
        'agy-anthropic-thinking-v1:' + JSON.stringify([{ type: 'redacted_thinking', data }])
      ).toString('base64');

    // 1. Multi-step active tool loop: step 1 unsigned, step 2 signed -> MUST disable thinking
    const multiStepUnsignedEarlier = buildAnthropicPayload({
      modelConfig,
      reasoningEffort: 'high',
      request: {
        contents: [
          { role: 'user', parts: [{ text: 'Inspect files' }] },
          { role: 'model', parts: [{ functionCall: { id: 'c1', name: 'read_a', args: {} } }] },
          { role: 'model', parts: [{ functionResponse: { id: 'c1', name: 'read_a', response: { ok: true } } }] },
          {
            role: 'model',
            parts: [{ functionCall: { id: 'c2', name: 'read_b', args: {} }, thoughtSignature: signedThinking('sig_2') }],
          },
          { role: 'model', parts: [{ functionResponse: { id: 'c2', name: 'read_b', response: { ok: true } } }] },
        ],
      },
    });
    assert.equal(multiStepUnsignedEarlier.thinking, undefined);

    // 2. Three-step unbroken chain: step 1 unsigned, step 2 redacted_thinking, step 3 thinking -> MUST disable thinking
    const threeStepUnsignedRoot = buildAnthropicPayload({
      modelConfig,
      reasoningEffort: 'high',
      request: {
        contents: [
          { role: 'user', parts: [{ text: 'Inspect 3 files' }] },
          { role: 'model', parts: [{ functionCall: { id: 'c1', name: 't1', args: {} } }] },
          { role: 'model', parts: [{ functionResponse: { id: 'c1', name: 't1', response: { ok: 1 } } }] },
          {
            role: 'model',
            parts: [{ functionCall: { id: 'c2', name: 't2', args: {} }, thoughtSignature: redactedThinking('red_2') }],
          },
          { role: 'model', parts: [{ functionResponse: { id: 'c2', name: 't2', response: { ok: 2 } } }] },
          {
            role: 'model',
            parts: [{ functionCall: { id: 'c3', name: 't3', args: {} }, thoughtSignature: signedThinking('sig_3') }],
          },
          { role: 'model', parts: [{ functionResponse: { id: 'c3', name: 't3', response: { ok: 3 } } }] },
        ],
      },
    });
    assert.equal(threeStepUnsignedRoot.thinking, undefined);

    // 3. Multi-step unbroken chain where ALL assistant tool_use turns are signed -> thinking stays enabled
    const multiStepAllSigned = buildAnthropicPayload({
      modelConfig,
      reasoningEffort: 'high',
      request: {
        contents: [
          { role: 'user', parts: [{ text: 'Inspect files' }] },
          {
            role: 'model',
            parts: [{ functionCall: { id: 'c1', name: 'read_a', args: {} }, thoughtSignature: signedThinking('sig_1') }],
          },
          { role: 'model', parts: [{ functionResponse: { id: 'c1', name: 'read_a', response: { ok: true } } }] },
          {
            role: 'model',
            parts: [{ functionCall: { id: 'c2', name: 'read_b', args: {} }, thoughtSignature: redactedThinking('red_2') }],
          },
          { role: 'model', parts: [{ functionResponse: { id: 'c2', name: 'read_b', response: { ok: true } } }] },
        ],
      },
    });
    assert.equal(multiStepAllSigned.thinking?.type, 'enabled');

    // 4. Previous completed turn had unsigned tool_use, followed by a new non-tool_result user turn and a signed tool loop -> thinking stays enabled
    const priorCompletedTurnUnsigned = buildAnthropicPayload({
      modelConfig,
      reasoningEffort: 'high',
      request: {
        contents: [
          { role: 'user', parts: [{ text: 'First task' }] },
          { role: 'model', parts: [{ functionCall: { id: 'c1', name: 'old_tool', args: {} } }] },
          { role: 'model', parts: [{ functionResponse: { id: 'c1', name: 'old_tool', response: { ok: true } } }] },
          { role: 'model', parts: [{ text: 'Finished first task.' }] },
          { role: 'user', parts: [{ text: 'Second task' }] },
          {
            role: 'model',
            parts: [{ functionCall: { id: 'c2', name: 'new_tool', args: {} }, thoughtSignature: signedThinking('sig_new') }],
          },
          { role: 'model', parts: [{ functionResponse: { id: 'c2', name: 'new_tool', response: { ok: true } } }] },
        ],
      },
    });
    assert.equal(priorCompletedTurnUnsigned.thinking?.type, 'enabled');

    // 5. Active chain starting at index 0 (no prior user message) & hybrid tool_result+text user message
    const startingAtZero = buildAnthropicPayload({
      modelConfig,
      reasoningEffort: 'high',
      request: {
        contents: [
          { role: 'model', parts: [{ functionCall: { id: 'c0', name: 'boot', args: {} } }] },
          { role: 'model', parts: [{ functionResponse: { id: 'c0', name: 'boot', response: { ok: true } } }] },
        ],
      },
    });
    assert.equal(startingAtZero.thinking, undefined);

    const hybridToolResultAndText = buildAnthropicPayload({
      modelConfig,
      reasoningEffort: 'high',
      request: {
        contents: [
          { role: 'user', parts: [{ text: 'Start' }] },
          { role: 'model', parts: [{ functionCall: { id: 'c1', name: 't1', args: {} } }] },
          { role: 'model', parts: [{ functionResponse: { id: 'c1', name: 't1', response: { ok: 1 } } }] },
          { role: 'user', parts: [{ text: 'Also check B' }] },
          {
            role: 'model',
            parts: [{ functionCall: { id: 'c2', name: 't2', args: {} }, thoughtSignature: signedThinking('sig_2') }],
          },
          { role: 'model', parts: [{ functionResponse: { id: 'c2', name: 't2', response: { ok: 2 } } }] },
        ],
      },
    });
    assert.equal(hybridToolResultAndText.thinking, undefined);

    // 6. Direct hasUnsignedActiveToolLoop checks: empty signature / empty redacted data / non-thinking assistant
    assert.equal(
      hasUnsignedActiveToolLoop([
        { role: 'user', content: [{ type: 'text', text: 'go' }] },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'unsigned', signature: '' },
            { type: 'tool_use', id: 'c1', name: 't1', input: {} },
          ],
        },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'ok' }] },
      ]),
      true
    );
    assert.equal(
      hasUnsignedActiveToolLoop([
        { role: 'user', content: [{ type: 'text', text: 'go' }] },
        {
          role: 'assistant',
          content: [
            { type: 'redacted_thinking', data: '' },
            { type: 'tool_use', id: 'c1', name: 't1', input: {} },
          ],
        },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'ok' }] },
      ]),
      true
    );
    assert.equal(
      hasUnsignedActiveToolLoop([
        { role: 'user', content: [{ type: 'text', text: 'go' }] },
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'no thinking block' }],
        },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'ok' }] },
      ]),
      true
    );
  });
});
