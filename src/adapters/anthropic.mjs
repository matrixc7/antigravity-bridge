import { randomUUID } from 'node:crypto';
import {
  ensureObjectSchema,
  httpError,
  joinApiPath,
  postStream,
  responseChunk,
  sseEvents,
  toolsFor,
} from '../wire.mjs';

export const ANTHROPIC_VERSION = '2023-06-01';
export const ANTHROPIC_SIGNATURE_PREFIX = 'agy-anthropic-thinking-v1:';

const DEFAULT_THINKING_BUDGETS = {
  minimal: 2048,
  low: 4096,
  medium: 10240,
  high: 24576,
  xhigh: 32768,
  max: 32768,
  ultra: 32768,
};

export function encodeAnthropicThinkingBlocks(blocks) {
  if (!Array.isArray(blocks) || !blocks.length) return undefined;
  return Buffer.from(ANTHROPIC_SIGNATURE_PREFIX + JSON.stringify(blocks)).toString('base64');
}

export function decodeAnthropicThinkingBlocks(signature) {
  if (!signature || typeof signature !== 'string') return [];
  let decoded;
  try {
    decoded = Buffer.from(signature, 'base64').toString('utf8');
  } catch {
    return [];
  }
  if (!decoded.startsWith(ANTHROPIC_SIGNATURE_PREFIX)) return [];
  let parsed;
  try {
    parsed = JSON.parse(decoded.slice(ANTHROPIC_SIGNATURE_PREFIX.length));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (block) =>
      (block?.type === 'thinking' &&
        typeof block.thinking === 'string' &&
        typeof block.signature === 'string' &&
        block.signature.length > 0) ||
      (block?.type === 'redacted_thinking' && typeof block.data === 'string' && block.data.length > 0)
  );
}

function toAnthropicContentBlocks(parts) {
  const blocks = [];
  for (const part of parts || []) {
    if (typeof part.text === 'string') {
      if (part.text) blocks.push({ type: 'text', text: part.text });
      continue;
    }
    if (part.inlineData?.mimeType?.startsWith('image/') && typeof part.inlineData.data === 'string') {
      blocks.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: part.inlineData.mimeType,
          data: part.inlineData.data,
        },
      });
      continue;
    }
    const keys = Object.keys(part || {}).filter((k) => part[k] !== undefined);
    if (keys.length === 0 || keys.every((k) => k === 'thoughtSignature' || k === 'thought')) {
      continue;
    }
    throw new Error('The selected Anthropic provider does not support this message attachment');
  }
  return blocks;
}

function isThinkingBlock(block) {
  return block?.type === 'thinking' || block?.type === 'redacted_thinking';
}

function thinkingDedupKey(block) {
  return block.type === 'thinking' ? `t:${block.signature}` : `r:${block.data}`;
}

function pushMergedMessage(messages, role, blocks) {
  if (!blocks.length) return;
  const last = messages.at(-1);
  if (last && last.role === role) {
    if (role === 'assistant') {
      const existingThinking = [];
      const existingOther = [];
      const seenThinking = new Set();
      for (const blk of last.content) {
        if (isThinkingBlock(blk)) {
          seenThinking.add(thinkingDedupKey(blk));
          existingThinking.push(blk);
        } else {
          existingOther.push(blk);
        }
      }
      const newThinking = [];
      const newOther = [];
      for (const blk of blocks) {
        if (isThinkingBlock(blk)) {
          const key = thinkingDedupKey(blk);
          if (!seenThinking.has(key)) {
            seenThinking.add(key);
            newThinking.push(blk);
          }
        } else {
          newOther.push(blk);
        }
      }
      last.content = [...existingThinking, ...newThinking, ...existingOther, ...newOther];
    } else {
      last.content.push(...blocks);
    }
  } else {
    messages.push({ role, content: [...blocks] });
  }
}

function buildAnthropicMessages(request) {
  const messages = [];
  const pendingCalls = [];
  let callNumber = 0;

  function addToolResult(result) {
    const position = pendingCalls.findIndex((call) =>
      result.id ? call.id === result.id : call.name === result.name
    );
    if (position < 0) {
      throw new Error('A tool result has no matching call in the conversation');
    }
    const [call] = pendingCalls.splice(position, 1);
    const value = result.response;
    const textContent = typeof value === 'string' ? value : JSON.stringify(value ?? {});
    const extraBlocks = result.parts?.length ? toAnthropicContentBlocks(result.parts) : [];
    const content = extraBlocks.length
      ? textContent
        ? [{ type: 'text', text: textContent }, ...extraBlocks]
        : extraBlocks
      : textContent;
    pushMergedMessage(messages, 'user', [
      {
        type: 'tool_result',
        tool_use_id: call.id,
        content,
      },
    ]);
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
      const thinkingBlocks = [];
      const seenThinkingKeys = new Set();
      const nonThinkingBlocks = [];

      const addSignedBlocks = (signature) => {
        for (const blk of decodeAnthropicThinkingBlocks(signature)) {
          const dedupKey = thinkingDedupKey(blk);
          if (!seenThinkingKeys.has(dedupKey)) {
            seenThinkingKeys.add(dedupKey);
            thinkingBlocks.push(blk);
          }
        }
      };

      for (const part of parts) {
        if (part.thought) {
          if (part.thoughtSignature) addSignedBlocks(part.thoughtSignature);
          continue;
        }
        if (part.functionCall) {
          if (part.thoughtSignature) addSignedBlocks(part.thoughtSignature);
          const { name, args, id } = part.functionCall;
          if (!name) throw new Error('A tool call in the conversation has no name');
          const callId = id || `toolu_hist_${++callNumber}`;
          nonThinkingBlocks.push({
            type: 'tool_use',
            id: callId,
            name,
            input: args && typeof args === 'object' && !Array.isArray(args) ? args : {},
          });
          pendingCalls.push({ id: callId, name });
          continue;
        }
        nonThinkingBlocks.push(...toAnthropicContentBlocks([part]));
      }

      pushMergedMessage(messages, 'assistant', [...thinkingBlocks, ...nonThinkingBlocks]);
      continue;
    }

    const userBlocks = toAnthropicContentBlocks(parts);
    pushMergedMessage(messages, 'user', userBlocks);
  }

  if (pendingCalls.length) {
    throw new Error('The conversation has unfinished tool results');
  }

  // Place an ephemeral prompt cache breakpoint on the final cacheable block of history.
  for (let m = messages.length - 1; m >= 0; m -= 1) {
    const content = messages[m].content;
    let tagged = false;
    for (let b = content.length - 1; b >= 0; b -= 1) {
      const block = content[b];
      if (block.type !== 'thinking' && block.type !== 'redacted_thinking') {
        block.cache_control = { type: 'ephemeral' };
        tagged = true;
        break;
      }
    }
    if (tagged) break;
  }

  return messages;
}

function buildAnthropicSystem(request) {
  const parts = request.systemInstruction?.parts || [];
  const blocks = [];
  for (const part of parts) {
    if (typeof part.text === 'string' && part.text) {
      blocks.push({ type: 'text', text: part.text });
    } else if (part.text === '') {
      continue;
    } else {
      throw new Error('System instructions must contain text');
    }
  }
  if (blocks.length) {
    blocks[blocks.length - 1].cache_control = { type: 'ephemeral' };
  }
  return blocks;
}

function buildAnthropicTools(request, modelConfig) {
  let declarations = toolsFor(request);
  const calling = request.toolConfig?.functionCallingConfig;
  if (calling?.allowedFunctionNames?.length) {
    declarations = declarations.filter((t) =>
      calling.allowedFunctionNames.includes(t.function.name)
    );
    if (!declarations.length) {
      throw new Error('No requested tool is available for this model');
    }
  }
  if (!declarations.length) return {};

  const tools = declarations.map(({ function: fn }) => ({
    name: fn.name,
    ...(fn.description ? { description: fn.description } : {}),
    input_schema: ensureObjectSchema(fn.parameters),
  }));
  tools[tools.length - 1].cache_control = { type: 'ephemeral' };

  const disableParallel = !modelConfig.parallelToolCalls;
  let toolChoice;
  if (calling?.mode === 'NONE') {
    toolChoice = { type: 'none' };
  } else if (calling?.mode === 'ANY') {
    toolChoice = {
      type: 'any',
      ...(disableParallel ? { disable_parallel_tool_use: true } : {}),
    };
  } else if (!calling?.mode || calling.mode === 'AUTO') {
    toolChoice = {
      type: 'auto',
      ...(disableParallel ? { disable_parallel_tool_use: true } : {}),
    };
  } else {
    throw new Error(`Unsupported tool calling mode: ${calling.mode}`);
  }

  return { tools, tool_choice: toolChoice };
}

function isSignedThinkingBlock(block) {
  return (
    (block?.type === 'thinking' &&
      typeof block.signature === 'string' &&
      block.signature.length > 0) ||
    (block?.type === 'redacted_thinking' &&
      typeof block.data === 'string' &&
      block.data.length > 0)
  );
}

function isToolResultUserMessage(msg) {
  return (
    msg?.role === 'user' &&
    Array.isArray(msg.content) &&
    msg.content.some((blk) => blk?.type === 'tool_result')
  );
}

export function hasUnsignedActiveToolLoop(messages) {
  if (!Array.isArray(messages) || messages.length < 2) return false;
  if (!isToolResultUserMessage(messages.at(-1))) return false;

  for (let i = messages.length - 2; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg?.role === 'user') {
      if (!isToolResultUserMessage(msg)) break;
      continue;
    }
    if (msg?.role === 'assistant') {
      if (!Array.isArray(msg.content) || !msg.content.length || !isSignedThinkingBlock(msg.content[0])) {
        return true;
      }
      continue;
    }
    break;
  }
  return false;
}

export function buildAnthropicPayload({ modelConfig, request, reasoningEffort }) {
  if (!modelConfig?.model) throw new Error('A model name is required');
  const gen = request.generationConfig || {};
  if (gen.responseMimeType && gen.responseMimeType !== 'text/plain') {
    throw new Error('The selected Anthropic provider does not support this response format');
  }

  const system = buildAnthropicSystem(request);
  const messages = buildAnthropicMessages(request);
  const toolFields = buildAnthropicTools(request, modelConfig);

  // Anthropic rejects thinking when tool_choice forces tool use (`any`/`tool`) or when
  // continuing an active tool-use loop where any assistant tool_use turn lacks a signed thinking block.
  const forcedToolChoice =
    toolFields.tool_choice?.type === 'any' || toolFields.tool_choice?.type === 'tool';
  const unsignedToolLoop = hasUnsignedActiveToolLoop(messages);
  const allowThinking = !forcedToolChoice && !unsignedToolLoop;

  let maxTokens = gen.maxOutputTokens ?? modelConfig.maxOutputTokens ?? 8192;
  let thinking;
  if (allowThinking && reasoningEffort && reasoningEffort !== 'none') {
    const desiredBudget =
      modelConfig.thinkingBudgets?.[reasoningEffort] ??
      DEFAULT_THINKING_BUDGETS[reasoningEffort] ??
      10240;
    if (desiredBudget >= 1024) {
      const capMax = Math.max(maxTokens, modelConfig.maxOutputTokens ?? maxTokens);
      if (maxTokens <= desiredBudget && capMax > desiredBudget) {
        maxTokens = Math.min(capMax, desiredBudget + 4096);
      }
      const budget = Math.min(desiredBudget, maxTokens - 1024);
      if (budget >= 1024) {
        thinking = { type: 'enabled', budget_tokens: budget };
      }
    }
  }

  const payload = {
    model: modelConfig.model,
    max_tokens: maxTokens,
    stream: true,
    messages,
  };
  if (system.length) payload.system = system;
  if (thinking) {
    payload.thinking = thinking;
  } else {
    if (gen.temperature != null) payload.temperature = gen.temperature;
    if (gen.topP != null) payload.top_p = gen.topP;
  }
  if (gen.stopSequences?.length) payload.stop_sequences = gen.stopSequences;

  return { ...payload, ...toolFields };
}

function mapStopReason(stopReason) {
  if (!stopReason || stopReason === 'end_turn' || stopReason === 'stop_sequence' || stopReason === 'tool_use') {
    return 'STOP';
  }
  if (stopReason === 'max_tokens') return 'MAX_TOKENS';
  if (stopReason === 'refusal') return 'SAFETY';
  return 'STOP';
}

export async function generateAnthropic({
  provider,
  apiKey,
  modelConfig,
  request,
  reasoningEffort,
  signal,
  onChunk,
  upstreamProxy,
  env,
  fetch: customFetch,
  tlsOptions,
  retryDelay,
  logger,
}) {
  const url = joinApiPath(provider.baseUrl, 'v1', '/messages');
  const payload = buildAnthropicPayload({ modelConfig, request, reasoningEffort });
  const headers = {
    'anthropic-version': ANTHROPIC_VERSION,
    ...(provider.headers || {}),
    'content-type': 'application/json',
    accept: 'text/event-stream',
  };
  if (apiKey) {
    if (provider.authMode === 'bearer') headers.authorization = `Bearer ${apiKey}`;
    else headers['x-api-key'] = apiKey;
  }

  const response = await postStream(
    url,
    {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal,
      redirect: 'error',
    },
    { fetch: customFetch, upstreamProxy, env, tlsOptions, delay: retryDelay, logger }
  );
  if (!response.ok) throw await httpError(response);
  if (!response.body) throw new Error('The model provider returned an empty response');

  const blocks = new Map();
  const turnThinkingBlocks = [];
  const completedTools = [];
  const usage = {
    input_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: 0,
  };
  let hasUsage = false;
  let stopReason = null;
  let finished = false;

  const mergeUsage = (u) => {
    if (!u || typeof u !== 'object') return;
    hasUsage = true;
    if (typeof u.input_tokens === 'number') {
      usage.input_tokens = Math.max(usage.input_tokens, u.input_tokens);
    }
    if (typeof u.cache_read_input_tokens === 'number') {
      usage.cache_read_input_tokens = Math.max(
        usage.cache_read_input_tokens,
        u.cache_read_input_tokens
      );
    }
    if (typeof u.cache_creation_input_tokens === 'number') {
      usage.cache_creation_input_tokens = Math.max(
        usage.cache_creation_input_tokens,
        u.cache_creation_input_tokens
      );
    }
    if (typeof u.output_tokens === 'number') {
      usage.output_tokens = Math.max(usage.output_tokens, u.output_tokens);
    }
  };

  for await (const sse of sseEvents(response.body)) {
    if (sse.data === '[DONE]') break;
    let event;
    try {
      event = JSON.parse(sse.data);
    } catch {
      throw new Error('The model provider returned invalid Anthropic SSE JSON');
    }
    const type = event.type || sse.event;
    if (type === 'error') {
      const detail = event.error?.message || event.message || JSON.stringify(event);
      throw new Error(`Anthropic stream error: ${String(detail).slice(0, 500)}`);
    }
    if (type === 'message_start') {
      mergeUsage(event.message?.usage);
    } else if (type === 'content_block_start') {
      const blk = event.content_block || {};
      if (blk.type === 'text') {
        blocks.set(event.index, { type: 'text' });
        if (typeof blk.text === 'string' && blk.text) {
          await onChunk(responseChunk([{ text: blk.text }]));
        }
      } else if (blk.type === 'thinking') {
        blocks.set(event.index, {
          type: 'thinking',
          thinking: typeof blk.thinking === 'string' ? blk.thinking : '',
          signature: typeof blk.signature === 'string' ? blk.signature : '',
        });
        if (typeof blk.thinking === 'string' && blk.thinking) {
          await onChunk(responseChunk([{ text: blk.thinking, thought: true }]));
        }
      } else if (blk.type === 'redacted_thinking') {
        blocks.set(event.index, { type: 'redacted_thinking', data: blk.data || '' });
        if (typeof blk.data === 'string' && blk.data) {
          turnThinkingBlocks.push({ type: 'redacted_thinking', data: blk.data });
        }
      } else if (blk.type === 'tool_use') {
        blocks.set(event.index, {
          type: 'tool_use',
          id: blk.id || `toolu_${randomUUID()}`,
          name: blk.name || '',
          inputJson: '',
          initialInput: blk.input,
        });
      }
    } else if (type === 'content_block_delta') {
      const delta = event.delta || {};
      const state = blocks.get(event.index);
      if (delta.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
        await onChunk(responseChunk([{ text: delta.text }]));
      } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
        if (state && state.type === 'thinking') state.thinking += delta.thinking;
        if (delta.thinking) {
          await onChunk(responseChunk([{ text: delta.thinking, thought: true }]));
        }
      } else if (delta.type === 'signature_delta' && typeof delta.signature === 'string') {
        if (state && state.type === 'thinking') state.signature += delta.signature;
      } else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
        if (state && state.type === 'tool_use') state.inputJson += delta.partial_json;
      }
    } else if (type === 'content_block_stop') {
      const state = blocks.get(event.index);
      if (state?.type === 'thinking' && state.signature) {
        turnThinkingBlocks.push({
          type: 'thinking',
          thinking: state.thinking,
          signature: state.signature,
        });
      } else if (state?.type === 'tool_use') {
        if (!state.name) throw new Error('Anthropic returned a tool_use block without a name');
        let args;
        if (state.inputJson.trim()) {
          try {
            args = JSON.parse(state.inputJson);
          } catch {
            throw new Error(`Anthropic returned invalid JSON arguments for tool ${state.name}`);
          }
        } else if (state.initialInput && typeof state.initialInput === 'object' && !Array.isArray(state.initialInput)) {
          args = state.initialInput;
        } else {
          args = {};
        }
        if (!args || Array.isArray(args) || typeof args !== 'object') {
          throw new Error(`Anthropic returned non-object arguments for tool ${state.name}`);
        }
        completedTools.push({
          functionCall: {
            id: state.id,
            name: state.name,
            args,
          },
        });
      }
      blocks.delete(event.index);
    } else if (type === 'message_delta') {
      mergeUsage(event.usage);
      if (event.delta?.stop_reason) stopReason = event.delta.stop_reason;
    } else if (type === 'message_stop') {
      const encodedThinking = encodeAnthropicThinkingBlocks(turnThinkingBlocks);
      const finalParts = [];
      if (completedTools.length) {
        for (let i = 0; i < completedTools.length; i += 1) {
          const part = { ...completedTools[i] };
          if (i === 0 && encodedThinking) {
            part.thoughtSignature = encodedThinking;
          }
          finalParts.push(part);
        }
      } else if (encodedThinking) {
        finalParts.push({ text: '', thought: true, thoughtSignature: encodedThinking });
      }
      await onChunk(responseChunk(finalParts, mapStopReason(stopReason)));

      if (hasUsage) {
        // Antigravity language_server computes inputTokens = promptTokenCount - cachedContentTokenCount,
        // so promptTokenCount MUST include uncached + cache_read + cache_creation tokens.
        const totalPromptTokens =
          usage.input_tokens + usage.cache_read_input_tokens + usage.cache_creation_input_tokens;
        await onChunk({
          usageMetadata: {
            promptTokenCount: totalPromptTokens,
            candidatesTokenCount: usage.output_tokens,
            totalTokenCount: totalPromptTokens + usage.output_tokens,
            cachedContentTokenCount: usage.cache_read_input_tokens,
          },
        });
      }
      finished = true;
    }
  }

  if (!finished) {
    throw new Error('The Anthropic stream ended before message_stop');
  }
  return {
    cacheWriteTokens: usage.cache_creation_input_tokens,
  };
}
