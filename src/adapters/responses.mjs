import {
  httpError,
  joinApiPath,
  messagesFor,
  postStream,
  responseChunk,
  sseData,
  toolsFor,
} from '../wire.mjs';

export const SIGNATURE_PREFIX = 'agy-openai-reasoning-v1:';

export function signatureFor(call, prefix) {
  const safePrefix = (prefix || []).filter((item) => {
    if (item.type === 'message') return true;
    if (item.type === 'reasoning') return Boolean(item.encrypted_content);
    return false;
  });
  return Buffer.from(SIGNATURE_PREFIX + JSON.stringify({ call, prefix: safePrefix })).toString('base64');
}

export function signatureFrom(signature) {
  if (!signature || typeof signature !== 'string') return undefined;
  let decoded;
  try {
    decoded = Buffer.from(signature, 'base64').toString('utf8');
  } catch {
    return undefined;
  }
  if (!decoded.startsWith(SIGNATURE_PREFIX)) return undefined;
  let metadata;
  try {
    metadata = JSON.parse(decoded.slice(SIGNATURE_PREFIX.length));
  } catch {
    throw new Error('The conversation contains invalid encrypted reasoning');
  }
  if (
    metadata?.call?.type !== 'function_call' ||
    !metadata.call.call_id ||
    !Array.isArray(metadata.prefix) ||
    metadata.prefix.some(
      (item) => item.type !== 'message' && (item.type !== 'reasoning' || !item.encrypted_content)
    )
  ) {
    throw new Error('The conversation contains invalid encrypted reasoning');
  }
  return metadata;
}

function callSignatures(request) {
  const signatures = new Map();
  let generatedId = 0;
  for (const content of request.contents || []) {
    if (content.role !== 'model') continue;
    for (const part of content.parts || []) {
      if (!part.functionCall) continue;
      const id = part.functionCall.id || `call_history_${++generatedId}`;
      const metadata = signatureFrom(part.thoughtSignature);
      if (metadata) signatures.set(id, metadata);
    }
  }
  return signatures;
}

function inputContent(content) {
  if (typeof content === 'string') return content;
  return content.map((part) => {
    if (part.type === 'text') return { type: 'input_text', text: part.text };
    return { type: 'input_image', image_url: part.image_url.url, detail: 'auto' };
  });
}

function replayPrefix(input, content, prefix) {
  const messages = prefix.filter((item) => item.type === 'message');
  if (!messages.length) {
    if (content) input.push({ role: 'assistant', content: inputContent(content) });
    input.push(...prefix);
    return true;
  }
  const expected = messages
    .flatMap((item) => item.content || [])
    .map((part) => {
      if (part.type === 'output_text') return part.text || '';
      if (part.type === 'refusal') return part.refusal || '';
      return '';
    })
    .join('');
  if (content && typeof content !== 'string') return false;
  let actual = content || '';
  let popCount = 0;
  while (
    actual.length < expected.length &&
    input.length - popCount > 0 &&
    input[input.length - 1 - popCount]?.role === 'assistant' &&
    typeof input[input.length - 1 - popCount].content === 'string'
  ) {
    actual = input[input.length - 1 - popCount].content + actual;
    popCount += 1;
  }
  if (actual !== expected) return false;
  for (let i = 0; i < popCount; i += 1) input.pop();
  input.push(...prefix);
  return true;
}

function inputFor(request) {
  const signatures = callSignatures(request);
  const originalCallIds = new Map();
  const input = [];

  for (const message of messagesFor(request, { includeReasoningHistory: false })) {
    if (message.role === 'tool') {
      input.push({
        type: 'function_call_output',
        call_id: originalCallIds.get(message.tool_call_id) || message.tool_call_id,
        output: message.content,
      });
      continue;
    }
    if (message.role !== 'assistant') {
      input.push({ role: message.role, content: inputContent(message.content) });
      continue;
    }
    let content = message.content;
    for (const call of message.tool_calls || []) {
      const metadata = signatureFrom(call._thoughtSignature) || signatures.get(call.id);
      if (metadata && replayPrefix(input, content, metadata.prefix)) {
        input.push(metadata.call);
        originalCallIds.set(call.id, metadata.call.call_id);
      } else {
        if (content) input.push({ role: 'assistant', content: inputContent(content) });
        if (metadata) {
          const reasoningItems = metadata.prefix.filter((item) => item.type === 'reasoning');
          if (reasoningItems.length) input.push(...reasoningItems);
          input.push(metadata.call);
          originalCallIds.set(call.id, metadata.call.call_id);
        } else {
          input.push({
            type: 'function_call',
            call_id: call.id,
            name: call.function.name,
            arguments: call.function.arguments,
          });
        }
      }
      content = null;
    }
    if (content) input.push({ role: 'assistant', content: inputContent(content) });
  }
  return input;
}

function toolFields(request, allowedTools) {
  const calling = request.toolConfig?.functionCallingConfig;
  if (calling?.mode && !['AUTO', 'ANY', 'NONE'].includes(calling.mode)) {
    throw new Error(`Unsupported tool calling mode: ${calling.mode}`);
  }
  const tools = toolsFor(request).map(({ function: fn }) => ({
    type: 'function',
    ...fn,
    strict: false,
  }));
  let callable = allowedTools ?? tools.map((tool) => tool.name);
  if (calling?.allowedFunctionNames?.length) {
    callable = callable.filter((name) => calling.allowedFunctionNames.includes(name));
    if (!callable.length) throw new Error('No requested tool is available for this model');
  }
  if (!tools.length) return {};
  if (calling?.mode === 'NONE' || !callable.length) {
    if (calling?.mode === 'ANY') throw new Error('No requested tool is available for this model');
    return { tools, tool_choice: 'none' };
  }
  const mode = calling?.mode === 'ANY' ? 'required' : 'auto';
  if (callable.length === tools.length) {
    return mode === 'required' ? { tools, tool_choice: mode } : { tools };
  }
  return {
    tools,
    tool_choice: {
      type: 'allowed_tools',
      mode,
      tools: callable.map((name) => ({ type: 'function', name })),
    },
  };
}

export function buildResponsesPayload({ modelConfig, request, reasoningEffort, cache = {} }) {
  if (!modelConfig?.model) throw new Error('A model name is required');
  if (
    request.generationConfig?.responseMimeType &&
    request.generationConfig.responseMimeType !== 'text/plain'
  ) {
    throw new Error('The selected provider does not support this response format');
  }
  const input = inputFor(request);
  if (cache.systemUpdate) {
    input.push({ role: 'developer', content: cache.systemUpdate });
  }
  const tools = toolFields(request, cache.allowedTools);
  const payload = {
    model: modelConfig.model,
    input,
    store: false,
    stream: true,
    parallel_tool_calls: Boolean(modelConfig.parallelToolCalls),
    include: ['reasoning.encrypted_content'],
  };
  if (reasoningEffort) {
    payload.reasoning =
      reasoningEffort === 'none'
        ? { effort: 'none' }
        : { effort: reasoningEffort, summary: 'auto' };
  }
  if (cache.key) payload.prompt_cache_key = cache.key;
  if (request.generationConfig?.maxOutputTokens != null) {
    payload.max_output_tokens = request.generationConfig.maxOutputTokens;
  }
  return { ...payload, ...tools };
}

function toolParts(output) {
  const parts = [];
  let prefix = [];
  for (const item of output || []) {
    if (item.type === 'reasoning' || item.type === 'message') {
      prefix.push(item);
      continue;
    }
    if (item.type !== 'function_call') {
      throw new Error(`Unsupported Responses output item: ${item.type}`);
    }
    if (!item.call_id || !item.name) {
      throw new Error('Responses API returned an incomplete function call');
    }
    let args;
    try {
      args = JSON.parse(item.arguments || '{}');
    } catch {
      throw new Error(`Responses API returned invalid JSON arguments for tool ${item.name}`);
    }
    if (!args || Array.isArray(args) || typeof args !== 'object') {
      throw new Error(`Responses API returned non-object arguments for tool ${item.name}`);
    }
    const part = {
      functionCall: { id: item.call_id, name: item.name, args },
      thoughtSignature: signatureFor(item, prefix),
    };
    prefix = [];
    parts.push(part);
  }
  return parts;
}

async function emitCompleted(
  responseObj,
  onChunk,
  { streamedText = false, streamedThought = false, effectiveOutput } = {}
) {
  let parts = [];
  let reason;
  const output = Array.isArray(effectiveOutput) ? effectiveOutput : (responseObj.output || []);
  if (responseObj.status === 'completed') {
    if (!streamedThought) {
      for (const item of output) {
        if (item.type === 'reasoning') {
          for (const s of item.summary || []) {
            if (s.type === 'summary_text' && typeof s.text === 'string' && s.text) {
              parts.push({ text: s.text, thought: true });
            }
          }
        }
      }
    }
    if (!streamedText) {
      for (const item of output) {
        if (item.type === 'message') {
          for (const c of item.content || []) {
            if (c.type === 'output_text' && typeof c.text === 'string' && c.text) {
              parts.push({ text: c.text });
            } else if (c.type === 'refusal' && typeof c.refusal === 'string' && c.refusal) {
              parts.push({ text: c.refusal });
            }
          }
        }
      }
    }
    parts.push(...toolParts(output));
    reason = 'STOP';
  } else if (
    responseObj.status === 'incomplete' &&
    responseObj.incomplete_details?.reason === 'max_output_tokens'
  ) {
    reason = 'MAX_TOKENS';
  } else if (
    responseObj.status === 'incomplete' &&
    responseObj.incomplete_details?.reason === 'content_filter'
  ) {
    reason = 'SAFETY';
  } else {
    throw new Error(
      `Responses API did not complete: ${responseObj.incomplete_details?.reason || responseObj.status}`
    );
  }
  await onChunk(responseChunk(parts, reason));
  const usage = responseObj.usage;
  if (usage) {
    await onChunk({
      usageMetadata: {
        promptTokenCount: usage.input_tokens ?? 0,
        candidatesTokenCount: usage.output_tokens ?? 0,
        totalTokenCount: usage.total_tokens ?? (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0),
        cachedContentTokenCount: usage.input_tokens_details?.cached_tokens ?? 0,
        thoughtsTokenCount: usage.output_tokens_details?.reasoning_tokens ?? 0,
      },
    });
  }
}

export async function generateResponses({
  provider,
  apiKey,
  modelConfig,
  request,
  reasoningEffort,
  cache,
  signal,
  onChunk,
  upstreamProxy,
  env,
  fetch: customFetch,
  tlsOptions,
  retryDelay,
  logger,
}) {
  const url = joinApiPath(provider.baseUrl, 'v1', '/responses');
  const payload = buildResponsesPayload({ modelConfig, request, reasoningEffort, cache });
  const headers = {
    ...(provider.headers || {}),
    'content-type': 'application/json',
    accept: 'text/event-stream',
  };
  if (apiKey) {
    if (provider.authMode === 'x-api-key') headers['x-api-key'] = apiKey;
    else headers.authorization = `Bearer ${apiKey}`;
  }
  if (cache?.session) {
    headers['session-id'] = cache.session;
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

  let finished = false;
  let streamedText = false;
  let streamedThought = false;
  let completed;
  const streamedItems = new Map();
  const itemIdToIndex = new Map();

  const resolveStreamIndex = (event) => {
    if (Number.isInteger(event.output_index) && event.output_index >= 0) return event.output_index;
    const itemId = event.item_id || event.item?.id;
    if (itemId && itemIdToIndex.has(itemId)) return itemIdToIndex.get(itemId);
    return streamedItems.size;
  };

  for await (const data of sseData(response.body)) {
    if (data === '[DONE]') break;
    let event;
    try {
      event = JSON.parse(data);
    } catch {
      throw new Error('The model provider returned invalid Responses SSE JSON');
    }
    if (event.type === 'response.output_text.delta' || event.type === 'response.refusal.delta') {
      if (typeof event.delta === 'string' && event.delta) {
        streamedText = true;
        await onChunk(responseChunk([{ text: event.delta }]));
      }
    } else if (event.type === 'response.reasoning_summary_text.delta') {
      if (typeof event.delta === 'string' && event.delta) {
        streamedThought = true;
        await onChunk(responseChunk([{ text: event.delta, thought: true }]));
      }
    } else if (event.type === 'response.output_item.added' && event.item && typeof event.item === 'object') {
      const idx = resolveStreamIndex(event);
      const copy = structuredClone(event.item);
      if (copy.type === 'function_call' && typeof copy.arguments !== 'string') {
        copy.arguments = '';
      }
      streamedItems.set(idx, copy);
      if (copy.id) itemIdToIndex.set(copy.id, idx);
    } else if (event.type === 'response.function_call_arguments.delta' && typeof event.delta === 'string') {
      const idx = resolveStreamIndex(event);
      const existing = streamedItems.get(idx);
      if (existing && existing.type === 'function_call') {
        existing.arguments = (existing.arguments || '') + event.delta;
      }
    } else if (event.type === 'response.function_call_arguments.done') {
      const idx = resolveStreamIndex(event);
      const existing = streamedItems.get(idx);
      if (existing && existing.type === 'function_call') {
        if (typeof event.arguments === 'string') existing.arguments = event.arguments;
        if (typeof event.name === 'string' && !existing.name) existing.name = event.name;
      }
    } else if (event.type === 'response.output_item.done' && event.item && typeof event.item === 'object') {
      const idx = resolveStreamIndex(event);
      const copy = structuredClone(event.item);
      streamedItems.set(idx, copy);
      if (copy.id) itemIdToIndex.set(copy.id, idx);
    } else if (event.type === 'response.completed' || event.type === 'response.incomplete') {
      if (finished) throw new Error('Responses API returned multiple finish events');
      const completedOutput = Array.isArray(event.response?.output) ? event.response.output : [];
      const streamedOutput = [...streamedItems.entries()]
        .sort(([a], [b]) => a - b)
        .map(([, item]) => item);
      const completedHasTools = completedOutput.some((i) => i?.type === 'function_call');
      const streamedHasTools = streamedOutput.some((i) => i?.type === 'function_call');
      const effectiveOutput =
        completedOutput.length > 0 && (completedHasTools || !streamedHasTools)
          ? completedOutput
          : streamedOutput.length > 0
            ? streamedOutput
            : completedOutput;
      await emitCompleted(event.response, onChunk, {
        streamedText,
        streamedThought,
        effectiveOutput,
      });
      completed = event.response;
      finished = true;
    } else if (event.type === 'response.failed' || event.type === 'error') {
      const errObj = event.error || event.response?.error || event;
      const detail =
        [errObj?.code, errObj?.message].filter(Boolean).join(': ') || JSON.stringify(event);
      throw new Error(`Responses API error${detail ? `: ${detail.slice(0, 500)}` : ''}`);
    }
  }
  if (!finished) throw new Error('The model stream ended before a finish event');
  return {
    cacheWriteTokens: completed?.usage?.input_tokens_details?.cache_write_tokens ?? 0,
  };
}
