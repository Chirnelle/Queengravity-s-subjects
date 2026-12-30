/**
 * Phase 4 / Track 4B — capability prober acceptance tests.
 *
 * Exercises the pure probe helpers in src/hub/discovery/capabilityProber.ts with
 * injected `fetchImpl` / `now` / `timeoutMs` / `signal` so no real network is used.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PROBE_CONCURRENCY,
  DEFAULT_PROBE_TIMEOUT_MS,
  DUMMY_TOOL_NAME,
  isToolsUnsupportedError,
  looksLikeReasoningModel,
  probeModelCapabilities,
  probeProviderModelsBatch,
  type CapabilityProbeInput,
} from '../hub/discovery/capabilityProber';

function jsonResponse(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
  });
}

interface CapturedCall {
  url: string;
  init: RequestInit & { body?: string };
}

function recordingFetch(
  responder: (call: CapturedCall) => Response | Promise<Response>,
): { fetchImpl: typeof fetch; calls: CapturedCall[] } {
  const calls: CapturedCall[] = [];
  const fetchImpl = vi.fn(async (input: unknown, init?: RequestInit) => {
    const call: CapturedCall = { url: String(input), init: (init ?? {}) as CapturedCall['init'] };
    calls.push(call);
    return responder(call);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function parseBody(call: CapturedCall): Record<string, any> {
  return JSON.parse(String(call.init.body ?? '{}'));
}

function baseInput(overrides: Partial<CapabilityProbeInput> & { fetchImpl: typeof fetch }): CapabilityProbeInput {
  return { modelId: 'test-model', baseUrl: 'https://api.openai.test/v1', apiFormat: 'openai', ...overrides };
}

// ───────────────────────────── Pure helpers ─────────────────────────────

describe('capabilityProber — pure helpers', () => {
  it('recognizes tool-rejection error strings', () => {
    const positive = [
      'Invalid request: tools are not supported by this model',
      "Unknown parameter: 'tools'.",
      'Unsupported parameter: tools',
      'tools: Extra inputs are not permitted',
      'Function calling is not supported for this model.',
      'This model does not support function calling.',
      'The model does not support tools.',
      'tool_calling is not enabled for this model',
    ];
    for (const message of positive) expect(isToolsUnsupportedError(message)).toBe(true);
  });

  it('does not misclassify unrelated 400 messages', () => {
    const negative = [
      'Invalid temperature value',
      'model_not_found: no such model',
      'context_length_exceeded',
      '',
      'You must provide a tools result for the previous tool call',
    ];
    for (const message of negative) expect(isToolsUnsupportedError(message)).toBe(false);
  });

  it('detects reasoning-capable model ids', () => {
    expect(looksLikeReasoningModel('deepseek-r1')).toBe(true);
    expect(looksLikeReasoningModel('o3-mini')).toBe(true);
    expect(looksLikeReasoningModel('qwen-qwq-32b')).toBe(true);
    expect(looksLikeReasoningModel('gpt-4o')).toBe(false);
    expect(looksLikeReasoningModel('claude-3-5-sonnet')).toBe(false);
  });

  it('exposes sane defaults', () => {
    expect(DEFAULT_PROBE_TIMEOUT_MS).toBe(8000);
    expect(DEFAULT_PROBE_CONCURRENCY).toBe(2);
    expect(DUMMY_TOOL_NAME).toBe('ping');
  });
});

// ───────────────────────────── OpenAI-compatible ─────────────────────────────

describe('probeModelCapabilities — OpenAI-compatible', () => {
  it('marks a 200 model as reachable + tool-capable with a 16-token ping probe', async () => {
    const { fetchImpl, calls } = recordingFetch(() =>
      jsonResponse({ choices: [{ message: { role: 'assistant', content: 'pong' } }] }),
    );
    const result = await probeModelCapabilities(baseInput({ modelId: 'gpt-4o', fetchImpl }));

    expect(result).toMatchObject({
      modelId: 'gpt-4o',
      reachable: true,
      supportsTools: true,
      supportsReasoning: false,
      statusCode: 200,
    });
    expect(result.errorKind).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.openai.test/v1/chat/completions');
    const body = parseBody(calls[0]);
    expect(body.max_tokens).toBe(16);
    expect(body.messages).toEqual([{ role: 'user', content: 'ping' }]);
    expect(body.tools).toHaveLength(1);
    expect(body.tools[0].type).toBe('function');
    expect(body.tools[0].function.name).toBe(DUMMY_TOOL_NAME);
  });

  it('flags reasoning by model id', async () => {
    const { fetchImpl } = recordingFetch(() => jsonResponse({ choices: [{ message: { content: 'ok' } }] }));
    const result = await probeModelCapabilities(baseInput({ modelId: 'deepseek-r1', fetchImpl }));
    expect(result.supportsReasoning).toBe(true);
  });

  it('flags reasoning by response evidence', async () => {
    const { fetchImpl } = recordingFetch(() =>
      jsonResponse({ choices: [{ message: { content: 'ok', reasoning_content: 'chain of thought' } }] }),
    );
    const result = await probeModelCapabilities(baseInput({ modelId: 'gpt-4o', fetchImpl }));
    expect(result.supportsReasoning).toBe(true);
  });

  it('reports latency from the injected clock', async () => {
    const { fetchImpl } = recordingFetch(() => jsonResponse({ choices: [{ message: { content: 'ok' } }] }));
    const ticks = [1000, 1042];
    let index = 0;
    const now = () => ticks[Math.min(index++, ticks.length - 1)];
    const result = await probeModelCapabilities(baseInput({ fetchImpl, now }));
    expect(result.latencyMs).toBe(42);
  });
});

// ───────────────────────────── Anthropic + Google ─────────────────────────────

describe('probeModelCapabilities — Anthropic / Google wire formats', () => {
  it('posts an Anthropic messages probe with x-api-key and input_schema tool', async () => {
    const { fetchImpl, calls } = recordingFetch(() =>
      jsonResponse({ content: [{ type: 'text', text: 'pong' }] }),
    );
    const result = await probeModelCapabilities(
      baseInput({
        modelId: 'claude-3-5-sonnet',
        baseUrl: 'https://api.anthropic.test',
        apiFormat: 'anthropic',
        apiKey: 'sk-ant-123',
        fetchImpl,
      }),
    );

    expect(result.reachable).toBe(true);
    expect(result.supportsTools).toBe(true);
    expect(calls[0].url).toBe('https://api.anthropic.test/v1/messages');
    expect(calls[0].init.headers).toMatchObject({ 'x-api-key': 'sk-ant-123', 'anthropic-version': '2023-06-01' });
    const body = parseBody(calls[0]);
    expect(body.max_tokens).toBe(16);
    expect(body.tools[0].input_schema).toEqual({ type: 'object', properties: {} });
  });

  it('posts a Google generateContent probe with x-goog-api-key and functionDeclarations', async () => {
    const { fetchImpl, calls } = recordingFetch(() =>
      jsonResponse({ candidates: [{ content: { parts: [{ text: 'pong' }] } }] }),
    );
    const result = await probeModelCapabilities(
      baseInput({
        modelId: 'gemini-1.5-flash',
        baseUrl: 'https://generativelanguage.googleapis.com',
        apiFormat: 'google',
        apiKey: 'goog-key',
        fetchImpl,
      }),
    );

    expect(result.reachable).toBe(true);
    expect(calls[0].url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent',
    );
    expect(calls[0].init.headers).toMatchObject({ 'x-goog-api-key': 'goog-key' });
    const body = parseBody(calls[0]);
    expect(body.generationConfig.maxOutputTokens).toBe(16);
    expect(body.tools[0].functionDeclarations[0].name).toBe(DUMMY_TOOL_NAME);
  });

  it('auto-detects the Google format from the host', async () => {
    const { fetchImpl, calls } = recordingFetch(() => jsonResponse({ candidates: [{ content: { parts: [] } }] }));
    await probeModelCapabilities(
      baseInput({
        modelId: 'gemini-2.0-flash',
        baseUrl: 'https://generativelanguage.googleapis.com',
        apiFormat: 'auto',
        fetchImpl,
      }),
    );
    expect(calls[0].url).toContain('/v1beta/models/gemini-2.0-flash:generateContent');
  });

  it('merges custom headers into the request', async () => {
    const { fetchImpl, calls } = recordingFetch(() => jsonResponse({ choices: [{ message: { content: 'ok' } }] }));
    await probeModelCapabilities(
      baseInput({ fetchImpl, customHeaders: { 'x-custom': 'yes' } }),
    );
    expect(calls[0].init.headers).toMatchObject({ 'x-custom': 'yes' });
  });
});

// ───────────────────────────── Error classification ─────────────────────────────

describe('probeModelCapabilities — status classification', () => {
  const cases: Array<{ status: number; errorKind: string; body?: unknown }> = [
    { status: 401, errorKind: 'auth' },
    { status: 403, errorKind: 'auth' },
    { status: 404, errorKind: 'not_found' },
    { status: 429, errorKind: 'rate_limit' },
    { status: 500, errorKind: 'http' },
    { status: 400, errorKind: 'http', body: { error: { message: 'invalid temperature' } } },
  ];

  for (const testCase of cases) {
    it(`maps HTTP ${testCase.status} to "${testCase.errorKind}"`, async () => {
      const { fetchImpl } = recordingFetch(() =>
        jsonResponse(testCase.body ?? { error: { message: 'boom' } }, { status: testCase.status }),
      );
      const result = await probeModelCapabilities(baseInput({ fetchImpl }));
      expect(result.reachable).toBe(false);
      expect(result.supportsTools).toBe(false);
      expect(result.statusCode).toBe(testCase.status);
      expect(result.errorKind).toBe(testCase.errorKind);
    });
  }

  it('maps a network failure to "network"', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    const result = await probeModelCapabilities(baseInput({ fetchImpl }));
    expect(result.reachable).toBe(false);
    expect(result.errorKind).toBe('network');
  });

  it('maps a hung request to "timeout"', async () => {
    const hangingFetch = ((_url: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        const signal = init?.signal;
        const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        if (signal?.aborted) onAbort();
        else signal?.addEventListener('abort', onAbort, { once: true });
      })) as unknown as typeof fetch;
    const result = await probeModelCapabilities(baseInput({ fetchImpl: hangingFetch, timeoutMs: 20 }));
    expect(result.reachable).toBe(false);
    expect(result.errorKind).toBe('timeout');
  });

  it('maps a pre-aborted external signal to "timeout"', async () => {
    const abortRespectingFetch = ((_url: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        if (init?.signal?.aborted) reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      })) as unknown as typeof fetch;
    const controller = new AbortController();
    controller.abort();
    const result = await probeModelCapabilities(
      baseInput({ fetchImpl: abortRespectingFetch, signal: controller.signal }),
    );
    expect(result.reachable).toBe(false);
    expect(result.errorKind).toBe('timeout');
  });
});

// ───────────────────────────── Tools-unsupported isolation ─────────────────────────────

describe('probeModelCapabilities — tools-unsupported isolation', () => {
  const toolRejections: Array<{ label: string; status: number; body: unknown }> = [
    {
      label: 'OpenAI "tools are not supported"',
      status: 400,
      body: { error: { message: 'Invalid request: tools are not supported by this model' } },
    },
    {
      label: "OpenAI \"Unknown parameter: 'tools'\"",
      status: 400,
      body: { error: { message: "Unknown parameter: 'tools'." } },
    },
    {
      label: '422 unsupported parameter',
      status: 422,
      body: { error: { message: 'Unsupported parameter: tools' } },
    },
    {
      label: 'Anthropic extra inputs',
      status: 400,
      body: { type: 'error', error: { type: 'invalid_request_error', message: 'tools: Extra inputs are not permitted' } },
    },
    {
      label: 'Google function calling unsupported',
      status: 400,
      body: { error: { code: 400, message: 'Function calling is not supported for this model.', status: 'INVALID_ARGUMENT' } },
    },
    {
      label: 'plain-text model rejecting tools',
      status: 400,
      body: { error: { message: 'This model does not support function calling.' } },
    },
  ];

  for (const rejection of toolRejections) {
    it(`keeps ${rejection.label} reachable but text-only`, async () => {
      const { fetchImpl } = recordingFetch(() => jsonResponse(rejection.body, { status: rejection.status }));
      const result = await probeModelCapabilities(baseInput({ modelId: 'plain-model', fetchImpl }));
      expect(result.reachable).toBe(true);
      expect(result.supportsTools).toBe(false);
      expect(result.supportsReasoning).toBe(false);
      expect(result.errorKind).toBe('tools_unsupported');
      expect(result.statusCode).toBe(rejection.status);
    });
  }
});

// ───────────────────────────── Batch probing ─────────────────────────────

describe('probeProviderModelsBatch', () => {
  function modelRoute(bodyOf: (call: CapturedCall) => { status: number; body: unknown }) {
    return recordingFetch((call) => {
      const { status, body } = bodyOf(call);
      return jsonResponse(body, { status });
    });
  }

  it('categorizes healthy / text-only / failed models', async () => {
    const { fetchImpl } = modelRoute((call) => {
      const model = parseBody(call).model;
      if (model === 'b') return { status: 400, body: { error: { message: 'tools are not supported' } } };
      if (model === 'c') return { status: 401, body: { error: { message: 'unauthorized' } } };
      return { status: 200, body: { choices: [{ message: { content: 'ok' } }] } };
    });

    const batch = await probeProviderModelsBatch({
      models: ['a', 'b', 'c', 'd'],
      baseUrl: 'https://api.openai.test/v1',
      apiFormat: 'openai',
      fetchImpl,
    });

    expect(batch.results.map((entry) => entry.modelId)).toEqual(['a', 'b', 'c', 'd']);
    expect(batch.healthyToolModels.map((entry) => entry.modelId)).toEqual(['a', 'd']);
    expect(batch.textOnlyModels.map((entry) => entry.modelId)).toEqual(['b']);
    expect(batch.failedModels.map((entry) => entry.modelId)).toEqual(['c']);
  });

  it('never exceeds the configured concurrency', async () => {
    let active = 0;
    let peak = 0;
    const fetchImpl = vi.fn(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 8));
      active -= 1;
      return jsonResponse({ choices: [{ message: { content: 'ok' } }] });
    }) as unknown as typeof fetch;

    const batch = await probeProviderModelsBatch({
      models: ['a', 'b', 'c', 'd', 'e'],
      baseUrl: 'https://api.openai.test/v1',
      apiFormat: 'openai',
      concurrency: 2,
      fetchImpl,
    });

    expect(peak).toBeLessThanOrEqual(2);
    expect(batch.healthyToolModels).toHaveLength(5);
  });

  it('serializes when concurrency is 1', async () => {
    let active = 0;
    let peak = 0;
    const fetchImpl = vi.fn(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return jsonResponse({ choices: [{ message: { content: 'ok' } }] });
    }) as unknown as typeof fetch;

    await probeProviderModelsBatch({
      models: ['a', 'b', 'c'],
      baseUrl: 'https://api.openai.test/v1',
      apiFormat: 'openai',
      concurrency: 1,
      fetchImpl,
    });
    expect(peak).toBe(1);
  });

  it('skips models once the total budget is spent (marked failed/timeout)', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ choices: [{ message: { content: 'ok' } }] })) as unknown as typeof fetch;
    const ticks = [0, 5, 10, 15, 20, 25];
    let index = 0;
    const now = () => ticks[Math.min(index++, ticks.length - 1)];

    const batch = await probeProviderModelsBatch({
      models: ['a', 'b', 'c'],
      baseUrl: 'https://api.openai.test/v1',
      apiFormat: 'openai',
      totalBudgetMs: 1,
      concurrency: 1,
      fetchImpl,
      now,
    });

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(batch.failedModels).toHaveLength(3);
    expect(batch.failedModels.every((entry) => entry.errorKind === 'timeout' && entry.latencyMs === 0)).toBe(true);
  });

  it('short-circuits on an aborted signal', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ choices: [{ message: { content: 'ok' } }] })) as unknown as typeof fetch;
    const controller = new AbortController();
    controller.abort();

    const batch = await probeProviderModelsBatch({
      models: ['a', 'b'],
      baseUrl: 'https://api.openai.test/v1',
      apiFormat: 'openai',
      fetchImpl,
      signal: controller.signal,
    });

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(batch.failedModels).toHaveLength(2);
  });

  it('honors per-model provider/format overrides', async () => {
    const { fetchImpl, calls } = recordingFetch((call) => {
      const url = call.url;
      return url.includes('anthropic.example')
        ? jsonResponse({ content: [{ type: 'text', text: 'pong' }] })
        : jsonResponse({ choices: [{ message: { content: 'ok' } }] });
    });

    await probeProviderModelsBatch({
      models: [
        'openai-model',
        { modelId: 'claude-model', baseUrl: 'https://anthropic.example', apiFormat: 'anthropic' },
      ],
      baseUrl: 'https://api.openai.test/v1',
      apiFormat: 'openai',
      fetchImpl,
    });

    const urls = calls.map((call) => call.url).sort();
    expect(urls).toContain('https://api.openai.test/v1/chat/completions');
    expect(urls).toContain('https://anthropic.example/v1/messages');
  });
});
