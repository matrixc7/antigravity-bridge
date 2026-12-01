import { httpError, joinApiPath, postStream, sseData, streamError } from '../wire.mjs';

const STANDARD_THINKING_LEVELS = new Set(['minimal', 'low', 'medium', 'high']);

export function buildGeminiEndpoint(baseUrl, modelName) {
  const encodedModel = String(modelName)
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return `${joinApiPath(baseUrl, 'v1beta', `/models/${encodedModel}:streamGenerateContent`)}?alt=sse`;
}

export function buildGeminiPayload({ modelConfig, request, reasoningEffort }) {
  if (!modelConfig?.model) throw new Error('A model name is required');
  const payload = structuredClone(request || {});
  // Strip Cloud Code non-standard envelope/session fields before native Gemini /v1beta passthrough.
  delete payload.sessionId;
  delete payload.project;
  delete payload.userAgent;
  delete payload.requestType;
  delete payload.model;

  if (reasoningEffort !== undefined) {
    const gen = { ...(payload.generationConfig || {}) };
    const existingThinking =
      gen.thinkingConfig && typeof gen.thinkingConfig === 'object' ? { ...gen.thinkingConfig } : {};
    const customBudget = modelConfig.thinkingBudgets?.[reasoningEffort];
    if (customBudget !== undefined) {
      delete existingThinking.thinkingLevel;
      gen.thinkingConfig = {
        ...existingThinking,
        includeThoughts: customBudget > 0,
        thinkingBudget: customBudget,
      };
    } else if (reasoningEffort === 'none') {
      delete existingThinking.thinkingLevel;
      gen.thinkingConfig = {
        ...existingThinking,
        includeThoughts: false,
        thinkingBudget: 0,
      };
    } else if (STANDARD_THINKING_LEVELS.has(reasoningEffort)) {
      delete existingThinking.thinkingBudget;
      gen.thinkingConfig = {
        ...existingThinking,
        includeThoughts: true,
        thinkingLevel: reasoningEffort.toUpperCase(),
      };
    } else {
      delete existingThinking.thinkingBudget;
      gen.thinkingConfig = {
        ...existingThinking,
        includeThoughts: true,
        thinkingLevel: 'HIGH',
      };
    }
    payload.generationConfig = gen;
  }

  return payload;
}

export async function generateGemini({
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
  const url = buildGeminiEndpoint(provider.baseUrl, modelConfig.model);
  const payload = buildGeminiPayload({ modelConfig, request, reasoningEffort });
  const headers = {
    ...(provider.headers || {}),
    'content-type': 'application/json',
    accept: 'text/event-stream',
  };
  if (apiKey) {
    if (provider.authMode === 'bearer') headers.authorization = `Bearer ${apiKey}`;
    else if (provider.authMode === 'x-api-key') headers['x-api-key'] = apiKey;
    else headers['x-goog-api-key'] = apiKey;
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
  if (!response.ok) throw await httpError(response, 'gemini');
  if (!response.body) throw new Error('The model provider returned an empty response');

  let receivedChunks = 0;
  let finished = false;
  for await (const data of sseData(response.body)) {
    if (data === '[DONE]') {
      if (receivedChunks > 0) finished = true;
      break;
    }
    let event;
    try {
      event = JSON.parse(data);
    } catch {
      throw new Error('The model provider returned invalid Gemini SSE JSON');
    }
    if (event.error) {
      throw streamError('gemini', event.error);
    }
    const chunk = event.response && typeof event.response === 'object' ? event.response : event;
    const hasFinish = (chunk.candidates || []).some(
      (c) => typeof c?.finishReason === 'string' && c.finishReason && c.finishReason !== 'FINISH_REASON_UNSPECIFIED'
    );
    const hasBlock =
      typeof chunk.promptFeedback?.blockReason === 'string' &&
      chunk.promptFeedback.blockReason &&
      chunk.promptFeedback.blockReason !== 'BLOCK_REASON_UNSPECIFIED';
    if (hasFinish || hasBlock) finished = true;
    receivedChunks += 1;
    await onChunk(chunk);
  }
  if (!receivedChunks) {
    throw new Error('The Gemini stream ended without returning any chunks');
  }
  if (!finished) {
    throw new Error('The Gemini stream ended before a finish reason');
  }
  return { cacheWriteTokens: 0 };
}
