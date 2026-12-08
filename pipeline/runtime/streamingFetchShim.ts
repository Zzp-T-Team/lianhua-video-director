/**
 * Transparently upgrades OpenAI-compatible `/chat/completions` POST requests to
 * SSE streaming (`stream: true`) and reassembles them into a standard JSON
 * ChatCompletion response.
 *
 * Root cause: Cloudflare / reverse proxies enforce a ~100s first-byte timeout
 * on non-streaming HTTP responses, which long reasoning/story-analysis calls
 * exceed. Streaming sends SSE chunks immediately (TTFB ~2-3s) so long LLM
 * generations never time out at the proxy layer.
 */
let installed = false;

const reassembleSseToChatCompletion = async (
  response: Response,
): Promise<{ response: Response; emptyAbortedStream: boolean }> => {
  const reader = response.body?.getReader();
  if (!reader) return { response, emptyAbortedStream: false };

  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let id = '';
  let created = Math.floor(Date.now() / 1000);
  let model = '';
  let finishReason: string | null = null;
  let content = '';
  let refusal = '';
  let usage: unknown;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nlIdx: number;
    while ((nlIdx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nlIdx).trim();
      buffer = buffer.slice(nlIdx + 1);
      if (!line.startsWith('data:')) continue;
      const dataStr = line.slice(5).trim();
      if (!dataStr || dataStr === '[DONE]') continue;
      try {
        const chunk = JSON.parse(dataStr) as {
          id?: string;
          created?: number;
          model?: string;
          usage?: unknown;
          choices?: Array<{
            delta?: { content?: string; refusal?: string };
            finish_reason?: string | null;
          }>;
        };
        if (chunk.id && !id) id = chunk.id;
        if (typeof chunk.created === 'number') created = chunk.created;
        if (chunk.model && !model) model = chunk.model;
        if (chunk.usage) usage = chunk.usage;
        const choice = chunk.choices?.[0];
        if (choice) {
          if (typeof choice.delta?.content === 'string') content += choice.delta.content;
          if (typeof choice.delta?.refusal === 'string') refusal += choice.delta.refusal;
          if (choice.finish_reason) finishReason = choice.finish_reason;
        }
      } catch {
        // ignore non-JSON keepalive comments
      }
    }
  }

  const assembled = {
    id: id || `chatcmpl-stream-${Date.now()}`,
    object: 'chat.completion',
    created,
    model,
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content,
          ...(refusal ? { refusal } : {}),
        },
        finish_reason: finishReason || 'stop',
      },
    ],
    ...(usage ? { usage } : {}),
  };

  const emptyAbortedStream = !content && !refusal && (!finishReason || !usage);
  return {
    response: new Response(JSON.stringify(assembled), {
      status: response.status,
      statusText: response.statusText,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    }),
    emptyAbortedStream,
  };
};

const isTransientTransportError = (err: unknown): boolean => {
  const msg = err instanceof Error ? `${err.message} ${String((err as { cause?: unknown }).cause || '')}` : String(err);
  return /ECONNRESET|ETIMEDOUT|UND_ERR_SOCKET|other side closed|terminated|socket|network|fetch failed/i.test(msg);
};

const fetchWithTransportRetry = async (
  originalFetch: typeof globalThis.fetch,
  input: RequestInfo | URL,
  init: RequestInit,
  maxAttempts = 3,
): Promise<Response> => {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const resp = await originalFetch(input, init);
      if ((resp.status === 502 || resp.status === 504 || resp.status === 524) && attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 3000 * attempt));
        continue;
      }
      return resp;
    } catch (err) {
      if (isTransientTransportError(err) && attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 3000 * attempt));
        continue;
      }
      throw err;
    }
  }
  return originalFetch(input, init);
};

export const installStreamingChatFetchShim = (): void => {
  if (installed) return;
  installed = true;
  const originalFetch = globalThis.fetch.bind(globalThis);

  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method || 'GET').toUpperCase();
    if (
      method === 'POST'
      && /\/chat\/completions(?:\?|$)/i.test(url)
      && typeof init?.body === 'string'
    ) {
      try {
        const parsed = JSON.parse(init.body) as Record<string, unknown>;
        if (parsed && typeof parsed === 'object' && parsed.stream !== true) {
          // Do not stream image-output modalities (Gemini chat image)
          const modalities = parsed.modalities;
          const isImageChat = Array.isArray(modalities) && modalities.includes('image');
          if (!isImageChat) {
            const extraEffort =
              typeof parsed.model === 'string'
              && /^gpt-6\.1-sol/i.test(parsed.model)
              && parsed.reasoning_effort === undefined
                ? { reasoning_effort: 'low' }
                : {};
            const nextBody = JSON.stringify({ ...parsed, ...extraEffort, stream: true });
            for (let attempt = 1; attempt <= 3; attempt++) {
              const resp = await fetchWithTransportRetry(originalFetch, input, { ...init, body: nextBody }, 3);
              const ct = (resp.headers.get('content-type') || '').toLowerCase();
              if (resp.ok && ct.includes('text/event-stream')) {
                const { response: assembledResp, emptyAbortedStream } = await reassembleSseToChatCompletion(resp);
                if (emptyAbortedStream && attempt < 3) {
                  await new Promise((r) => setTimeout(r, 2500 * attempt));
                  continue;
                }
                return assembledResp;
              }
              return resp;
            }
          }
        }
      } catch {
        // Fall through to unmodified fetch
      }
    }
    if (method === 'POST' && /\/images\/(?:edits|generations)(?:\?|$)/i.test(url) && init) {
      return fetchWithTransportRetry(originalFetch, input, init, 3);
    }
    return originalFetch(input, init);
  };
};
