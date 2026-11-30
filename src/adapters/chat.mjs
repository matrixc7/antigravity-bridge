import { randomUUID } from 'node:crypto';
import {
  httpError,
  joinApiPath,
  messagesFor,
  postStream,
  responseChunk,
  sseData,
  toolsFor,
} from '../wire.mjs';

function cleanChatMessages(rawMessages) {
  return rawMessages.map((msg) => {
    if (msg.role === 'tool') {
      return {
        role: 'tool',
        tool_call_id: msg.tool_call_id,
        content: msg.content,
      };
    }
    if (msg.role === 'assistant') {
      const out = {
        role: 'assistant',
        content: msg.content,
      };
      if (typeof msg.reasoning_content === 'string') {
        out.reasoning_content = msg.reasoning_content;
      }
      if (Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
        out.tool_calls = msg.tool_calls.map((call) => ({
          id: call.id,
          type: 'function',
          function: {
            name: call.function.name,
            arguments: call.function.arguments,
          },
        }));
      }
      return out;
    }
    return {
      role: msg.role,
      content: msg.content,
    };
  });
}

export function buildChatPayload({ modelConfig, request, reasoningEffort }) {
  if (!modelConfig?.model || typeof modelConfig.model !== 'string') {
    throw new Error('A model name is required');
  }
  const rawMessages = messagesFor(request, {
    includeReasoningHistory: modelConfig.sendReasoningHistory !== false,
  });
  const payload = {
    model: modelConfig.model,
    messages: cleanChatMessages(rawMessages),
    stream: true,
    stream_options: { include_usage: true },
  };

  const config = request.generationConfig || {};
  if (config.temperature != null) payload.temperature = config.temperature;
  if (config.topP != null) payload.top_p = config.topP;
  if (config.maxOutputTokens != null) payload.max_tokens = config.maxOutputTokens;
  if (config.stopSequences?.length) payload.stop = config.stopSequences;
  if (config.responseMimeType && config.responseMimeType !== 'text/plain') {
    throw new Error('The selected provider does not support this response format');
  }

  if (reasoningEffort !== undefined) {
    payload.reasoning_effort = reasoningEffort;
  }

  let tools = toolsFor(request);
  const calling = request.toolConfig?.functionCallingConfig;
  if (calling?.allowedFunctionNames?.length) {
    tools = tools.filter((tool) => calling.allowedFunctionNames.includes(tool.function.name));
    if (!tools.length) throw new Error('No requested tool is available for this model');
  }
  if (tools.length) {
    payload.tools = tools;
    payload.parallel_tool_calls = Boolean(modelConfig.parallelToolCalls);
  }
  if (calling?.mode === 'ANY') payload.tool_choice = 'required';
  else if (calling?.mode === 'NONE') payload.tool_choice = 'none';
  else if (calling?.mode && calling.mode !== 'AUTO') {
    throw new Error(`Unsupported tool calling mode: ${calling.mode}`);
  }
  return payload;
}

function finishReasonFor(reason) {
  if (reason === 'stop' || reason === 'tool_calls' || reason === 'function_call') return 'STOP';
  if (reason === 'length') return 'MAX_TOKENS';
  if (reason === 'content_filter') return 'SAFETY';
  throw new Error(`Unsupported model finish reason: ${reason}`);
}

function toolParts(calls) {
  return [...calls.entries()]
    .sort(([left], [right]) => left - right)
    .map(([, call]) => {
      if (!call.name) throw new Error('The model returned a tool call without a name');
      let args;
      try {
        args = JSON.parse(call.arguments || '{}');
      } catch {
        throw new Error(`The model returned invalid arguments for tool ${call.name}`);
      }
      if (!args || Array.isArray(args) || typeof args !== 'object') {
        throw new Error(`The model returned non-object arguments for tool ${call.name}`);
      }
      return {
        functionCall: {
          id: call.id || `call_${randomUUID()}`,
          name: call.name,
          args,
        },
      };
    });
}

export async function generateChat({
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
  const url = joinApiPath(provider.baseUrl, 'v1', '/chat/completions');
  const payload = buildChatPayload({ modelConfig, request, reasoningEffort });
  const headers = {
    ...(provider.headers || {}),
    'content-type': 'application/json',
    accept: 'text/event-stream',
  };
  if (apiKey) {
    if (provider.authMode === 'x-api-key') headers['x-api-key'] = apiKey;
    else headers.authorization = `Bearer ${apiKey}`;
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

  const calls = new Map();
  let finished = false;
  for await (const data of sseData(response.body)) {
    if (data === '[DONE]') break;
    let event;
    try {
      event = JSON.parse(data);
    } catch {
      throw new Error('The model provider returned invalid Chat Completions SSE JSON');
    }
    if (event.error) {
      const detail = event.error?.message || JSON.stringify(event.error);
      throw new Error(`Chat Completions stream error: ${String(detail).slice(0, 500)}`);
    }
    const choice = event.choices?.find((item) => item.index === 0 || item.index == null);
    if (choice) {
      const delta = choice.delta || {};
      const reasoning = delta.reasoning_content ?? delta.reasoning;
      if (typeof reasoning === 'string' && reasoning) {
        await onChunk(responseChunk([{ text: reasoning, thought: true }]));
      }
      if (typeof delta.content === 'string' && delta.content) {
        await onChunk(responseChunk([{ text: delta.content }]));
      }
      if (typeof delta.refusal === 'string' && delta.refusal) {
        await onChunk(responseChunk([{ text: delta.refusal }]));
      }
      for (const fragment of delta.tool_calls || []) {
        if (!Number.isInteger(fragment.index) || fragment.index < 0) {
          throw new Error('The model returned a tool call without an index');
        }
        const call = calls.get(fragment.index) || { id: '', name: '', arguments: '' };
        const repeatedHeader = Boolean(fragment.id && call.id && fragment.id === call.id);
        if (fragment.id && !call.id) call.id = fragment.id;
        if (fragment.function?.name) {
          if (!call.name) call.name = fragment.function.name;
          else if (!repeatedHeader && fragment.function.name !== call.name) {
            call.name += fragment.function.name;
          }
        }
        if (fragment.function?.arguments) call.arguments += fragment.function.arguments;
        calls.set(fragment.index, call);
      }
      if (choice.finish_reason) {
        if (finished) throw new Error('The model returned multiple finish events');
        if (choice.finish_reason === 'tool_calls' && !calls.size) {
          throw new Error('The model reported tool calls without returning any');
        }
        await onChunk(responseChunk(toolParts(calls), finishReasonFor(choice.finish_reason)));
        finished = true;
      }
    }
    if (event.usage) {
      const promptTokens = event.usage.prompt_tokens ?? 0;
      const completionTokens = event.usage.completion_tokens ?? 0;
      await onChunk({
        usageMetadata: {
          promptTokenCount: promptTokens,
          candidatesTokenCount: completionTokens,
          totalTokenCount: event.usage.total_tokens ?? promptTokens + completionTokens,
          cachedContentTokenCount:
            event.usage.prompt_tokens_details?.cached_tokens ??
            event.usage.prompt_cache_hit_tokens ??
            0,
          thoughtsTokenCount: event.usage.completion_tokens_details?.reasoning_tokens ?? 0,
        },
      });
    }
  }
  if (!finished) throw new Error('The model stream ended before a finish event');
  return { cacheWriteTokens: 0 };
}
