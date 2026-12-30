/**
 * Track C (Agent 3) — API compatibility + self-healing + prompt caching.
 * Covers the pure helpers in src/hub/drivers/apiCompat.ts and their wiring in
 * src/hub/drivers/apiAgent.ts (empty-response retry, context-overflow shrink,
 * rate-limit passthrough, cache_control injection, think-tag stripping).
 */
import { describe, expect, it, vi } from 'vitest';
import {
  coerceToolSchemaForFormat,
  extractAndStripThinkTags,
  injectPromptCacheControl,
  isEmptyAssistantTurn,
  isContextOverflowError,
  normalizeOpenAIMessagesForProvider,
  parseRateLimitInfo,
  shrinkPayloadForContextOverflow,
  type RateLimitInfo,
} from '../hub/drivers/apiCompat';
import { runApiAgentTask } from '../hub/drivers/apiAgent';
import type { ProviderConfig, ProviderModelSpec } from '../hub/types';

function jsonResponse(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
  });
}

function openAiChat(content: unknown, extras: Record<string, unknown> = {}) {
  return {
    choices: [{ message: { role: 'assistant', content, ...extras }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 2 },
  };
}

const OPENAI_PROVIDER: ProviderConfig = {
  id: 'alpha-api',
  label: 'Alpha API',
  driver: 'api_agent',
  quota_driver: 'rate_limit',
  api_format: 'openai',
  base_url: 'https://alpha.test/v1',
  models: [{ id: 'alpha-1', context_window: 128000 }],
};
const OPENAI_MODEL: ProviderModelSpec = { id: 'alpha-1', context_window: 128000 };

const ANTHROPIC_PROVIDER: ProviderConfig = {
  id: 'workbuddy',
  label: 'WorkBuddy',
  driver: 'api_agent',
  quota_driver: 'oauth_credits',
  api_format: 'anthropic',
  base_url: 'https://api.anthropic.test',
  models: [{ id: 'claude-x', context_window: 200000 }],
};
const ANTHROPIC_MODEL: ProviderModelSpec = { id: 'claude-x', context_window: 200000 };

describe('apiCompat — think tag stripping', () => {
  it('strips <think>/<antThinking>/<internal_thought> and merges reasoning', () => {
    const raw =
      '<think>plan A</think>Answer starts here ' +
      '<antThinking>plan B</antThinking>' +
      '<internal_thought>plan C</internal_thought>' +
      '<subagent_report>completed: ok</subagent_report>';
    const result = extractAndStripThinkTags(raw, 'prior plan');
    expect(result.text).toBe('Answer starts here <subagent_report>completed: ok</subagent_report>');
    expect(result.thinking).toBe('prior plan\n\nplan A\n\nplan B\n\nplan C');
  });

  it('returns untouched text when no reasoning tags are present (no re-trimming)', () => {
    const raw = '\n  <subagent_report>done</subagent_report>\n';
    const result = extractAndStripThinkTags(raw);
    expect(result.text).toBe(raw);
    expect(result.thinking).toBe('');
  });

  it('does not eat <thinking> or <subagent_report> lookalikes', () => {
    const raw = '<thinking>not a known tag</thinking><subagent_report>ok</subagent_report>';
    expect(extractAndStripThinkTags(raw).text).toBe(raw);
  });

  it('treats an unterminated trailing think block as reasoning (truncated stream)', () => {
    const result = extractAndStripThinkTags('final answer<think>cut off mid');
    expect(result.text).toBe('final answer');
    expect(result.thinking).toBe('cut off mid');
  });
});

describe('apiCompat — empty assistant turns', () => {
  it('flags empty content without tool calls', () => {
    expect(isEmptyAssistantTurn('', [])).toBe(true);
    expect(isEmptyAssistantTurn('   \n ', undefined)).toBe(true);
    expect(isEmptyAssistantTurn(null, null)).toBe(true);
  });

  it('accepts content or tool calls', () => {
    expect(isEmptyAssistantTurn('hi', [])).toBe(false);
    expect(isEmptyAssistantTurn(null, [{ id: 'call_1' }])).toBe(false);
    expect(isEmptyAssistantTurn('', [{ id: 'call_1' }])).toBe(false);
  });
});

describe('apiCompat — OpenAI message normalization', () => {
  const messages: Array<Record<string, unknown>> = [
    { role: 'developer', content: 'dev-1' },
    { role: 'system', content: 'sys-2' },
    { role: 'user', content: 'hello' },
    { role: 'system', content: 'mid-note' },
    { role: 'user', content: 'carry on' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'toolu_01abc', function: { name: 'read_file', arguments: { path: 'a.txt' } } }],
    },
    { role: 'tool', tool_call_id: 'toolu_01abc', content: 'file body' },
    { role: 'tool', tool_call_id: 'orphan-id', content: 'ghost' },
  ];

  it('folds mid-conversation system messages on strict endpoints (Mistral)', () => {
    const out = normalizeOpenAIMessagesForProvider(messages, 'mistral-large https://api.mistral.ai/v1');
    expect(out[0]).toMatchObject({ role: 'system', content: 'dev-1\n\nsys-2' });
    expect(out.some((m) => m.role === 'system' && m.content === 'mid-note')).toBe(false);
    expect(out.some((m) => m.role === 'user' && String(m.content).includes('mid-note'))).toBe(true);
  });

  it('keeps mid-conversation system messages on tolerant endpoints', () => {
    const out = normalizeOpenAIMessagesForProvider(messages, 'openai https://api.openai.com/v1');
    expect(out.some((m) => m.role === 'system' && m.content === 'mid-note')).toBe(true);
  });

  it('normalizes tool_calls ids/arguments and drops orphan tool messages', () => {
    const out = normalizeOpenAIMessagesForProvider(messages, 'mistral-large');
    const assistant = out.find((m) => Array.isArray(m.tool_calls));
    const call = (assistant?.tool_calls as Array<Record<string, unknown>>)[0];
    expect(call.type).toBe('function');
    expect(typeof (call.function as Record<string, unknown>).arguments).toBe('string');
    expect(String(call.id)).toMatch(/^[a-z0-9]{9}$/);
    const toolMessages = out.filter((m) => m.role === 'tool');
    expect(toolMessages).toHaveLength(1);
    expect(toolMessages[0].tool_call_id).toBe(call.id);
  });

  it('is idempotent for Mistral tool ids', () => {
    const once = normalizeOpenAIMessagesForProvider(messages, 'mistral-large');
    const twice = normalizeOpenAIMessagesForProvider(once, 'mistral-large');
    const idOf = (list: Array<Record<string, unknown>>) => {
      const assistant = list.find((m) => Array.isArray(m.tool_calls));
      return (assistant?.tool_calls as Array<Record<string, unknown>>)[0].id;
    };
    expect(idOf(twice)).toBe(idOf(once));
  });
});

describe('apiCompat — strict schema coercion', () => {
  const schema = {
    type: 'object',
    additionalProperties: false,
    $defs: { Inner: { type: 'string' } },
    properties: {
      mode: { type: 'string', enum: ['a', 'b'], default: 'a' },
      nested: {
        additionalProperties: true,
        properties: { ref: { $ref: '#/$defs/Inner' } },
      },
    },
    required: ['mode'],
  };

  it('strips unsupported keywords recursively for Google', () => {
    const coerced = coerceToolSchemaForFormat(schema, 'google') as Record<string, any>;
    expect(coerced.$defs).toBeUndefined();
    expect(coerced.additionalProperties).toBeUndefined();
    expect(coerced.properties.mode.default).toBeUndefined();
    expect(coerced.properties.mode.enum).toEqual(['a', 'b']);
    expect(coerced.properties.nested.additionalProperties).toBeUndefined();
    expect(coerced.properties.nested.type).toBe('object');
    expect(coerced.properties.nested.properties.ref.$ref).toBeUndefined();
    expect(coerced.required).toEqual(['mode']);
  });

  it('returns non-strict formats unchanged', () => {
    expect(coerceToolSchemaForFormat(schema, 'openai')).toBe(schema);
    expect(coerceToolSchemaForFormat(schema, undefined)).toBe(schema);
  });
});

describe('apiCompat — prompt cache injection', () => {
  it('marks the Anthropic system prompt and last tool with ephemeral cache_control', () => {
    const payload = {
      model: 'claude',
      system: 'You are helpful.',
      tools: [{ name: 'read_file', input_schema: { type: 'object' } }],
      messages: [{ role: 'user', content: 'hi' }],
    };
    const injected = injectPromptCacheControl(payload, 'anthropic', 'workbuddy');
    expect(injected.system).toEqual([{ type: 'text', text: 'You are helpful.', cache_control: { type: 'ephemeral' } }]);
    const tools = injected.tools as Array<Record<string, unknown>>;
    expect(tools[tools.length - 1].cache_control).toEqual({ type: 'ephemeral' });
    // Input is never mutated.
    expect(payload.system).toBe('You are helpful.');
    expect((payload.tools[0] as Record<string, unknown>).cache_control).toBeUndefined();
  });

  it('is idempotent and respects the enabled switch', () => {
    const payload = { system: 'sys', messages: [{ role: 'user', content: 'hi' }] };
    const once = injectPromptCacheControl(payload, 'anthropic', 'x');
    const twice = injectPromptCacheControl(once, 'anthropic', 'x');
    expect(twice.system).toEqual(once.system);
    expect(injectPromptCacheControl(payload, 'anthropic', 'x', { enabled: false })).toBe(payload);
  });

  it('marks system / stable prefix on cache-capable OpenAI-compatible endpoints only', () => {
    const openaiPayload = {
      messages: [
        { role: 'system', content: 'SYS' },
        { role: 'user', content: 'hi' },
      ],
    };
    expect(injectPromptCacheControl(openaiPayload, 'openai', 'plain-vendor')).toBe(openaiPayload);

    const injected = injectPromptCacheControl(openaiPayload, 'openai', 'openrouter-claude-sonnet');
    const systemMessage = (injected.messages as Array<Record<string, unknown>>)[0];
    expect(systemMessage.content).toEqual([{ type: 'text', text: 'SYS', cache_control: { type: 'ephemeral' } }]);

    const deepseek = injectPromptCacheControl(openaiPayload, 'openai', 'deepseek');
    expect((deepseek.messages as Array<Record<string, unknown>>)[0].content).toEqual([
      { type: 'text', text: 'SYS', cache_control: { type: 'ephemeral' } },
    ]);
  });

  it('leaves Google and Ollama payloads untouched', () => {
    const google = { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] };
    const ollama = { messages: [{ role: 'system', content: 'SYS' }] };
    expect(injectPromptCacheControl(google, 'google', 'google_gemini')).toBe(google);
    expect(injectPromptCacheControl(ollama, 'ollama', 'ollama-local')).toBe(ollama);
  });
});

describe('apiCompat — context overflow helpers', () => {
  it('detects 413 and context-length 400/422 bodies', () => {
    expect(isContextOverflowError(413, '')).toBe(true);
    expect(isContextOverflowError(400, '{"error":{"code":"context_length_exceeded"}}')).toBe(true);
    expect(isContextOverflowError(400, 'This model maximum context length is 8192 tokens')).toBe(true);
    expect(isContextOverflowError(422, 'too many tokens in request')).toBe(true);
    expect(isContextOverflowError(400, 'invalid api key')).toBe(false);
    expect(isContextOverflowError(429, 'rate limited')).toBe(false);
  });

  it('truncates the oldest tool outputs while keeping the most recent intact', () => {
    const payload = {
      model: 'm',
      messages: [
        { role: 'system', content: 'SYS' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } }],
        },
        { role: 'tool', tool_call_id: 'c1', content: 'a'.repeat(4000) },
        { role: 'user', content: 'summarize' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'c2', type: 'function', function: { name: 'read_file', arguments: '{}' } }],
        },
        { role: 'tool', tool_call_id: 'c2', content: 'b'.repeat(4000) },
      ],
    };
    const shrunk = shrinkPayloadForContextOverflow(payload, 'openai');
    expect(shrunk.changed).toBe(true);
    expect(shrunk.truncatedOutputs).toBe(1);
    const messages = shrunk.payload.messages as Array<Record<string, unknown>>;
    expect(String(messages[2].content)).toContain('[truncated');
    expect(String(messages[2].content).length).toBeLessThan(1000);
    expect(messages[5].content).toBe('b'.repeat(4000));
    // Source payload stays untouched.
    expect(String((payload.messages[2] as Record<string, unknown>).content)).toHaveLength(4000);
  });

  it('reports no change when there is nothing to shrink', () => {
    const result = shrinkPayloadForContextOverflow({ messages: [{ role: 'system', content: 'SYS' }] }, 'openai');
    expect(result.changed).toBe(false);
  });
});

describe('apiCompat — rate-limit header snapshot', () => {
  it('parses limit/remaining/reset/retry-after into numbers', () => {
    const now = Date.parse('2025-01-01T00:00:00.000Z');
    const info = parseRateLimitInfo(
      {
        'x-ratelimit-limit-requests': '100',
        'x-ratelimit-remaining-requests': '42',
        'x-ratelimit-reset-requests': '30',
        'retry-after': '5',
      },
      now,
    );
    expect(info).toEqual({ limit: 100, remaining: 42, resetAt: now + 30_000, retryAfterSec: 5 });
    expect(parseRateLimitInfo({})).toBeUndefined();
    expect(parseRateLimitInfo(undefined)).toBeUndefined();
  });

  it('accepts anthropic-ratelimit-* headers', () => {
    const info = parseRateLimitInfo({
      'anthropic-ratelimit-requests-limit': '50',
      'anthropic-ratelimit-requests-remaining': '12',
    });
    expect(info).toEqual({ limit: 50, remaining: 12 });
  });
});

describe('apiAgent — empty response self-healing', () => {
  it('retries the same node once and succeeds when the retry has content', async () => {
    const bodies: any[] = [];
    let calls = 0;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      calls += 1;
      bodies.push(JSON.parse(String(init?.body ?? '{}')));
      return jsonResponse(openAiChat(calls === 1 ? '' : 'recovered answer'));
    }) as unknown as typeof fetch;

    const result = await runApiAgentTask({
      provider: OPENAI_PROVIDER,
      model: OPENAI_MODEL,
      apiKey: 'k',
      prompt: 'hi',
      fetch: fetchMock,
    });

    expect(calls).toBe(2);
    expect(result.text).toBe('recovered answer');
    const retryMessages = bodies[1].messages as Array<Record<string, unknown>>;
    expect(retryMessages.some((m) => String(m.content).includes('previous response was empty'))).toBe(true);
  });

  it('throws empty_content (not a silent success) when the retry is empty too', async () => {
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls += 1;
      return jsonResponse(openAiChat(''));
    }) as unknown as typeof fetch;

    const error = await runApiAgentTask({
      provider: OPENAI_PROVIDER,
      model: OPENAI_MODEL,
      apiKey: 'k',
      prompt: 'hi',
      fetch: fetchMock,
    }).catch((e) => e);

    expect(calls).toBe(2);
    expect(error).toMatchObject({ code: 'empty_content' });
    expect(String(error.message)).toMatch(/empty response/i);
  });

  it('does not treat tool-call-only responses as empty', async () => {
    const toolOnly = {
      choices: [
        {
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [
              { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } },
            ],
          },
        },
      ],
    };
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls += 1;
      return jsonResponse(calls === 1 ? toolOnly : openAiChat('done'));
    }) as unknown as typeof fetch;

    const result = await runApiAgentTask({
      provider: OPENAI_PROVIDER,
      model: OPENAI_MODEL,
      apiKey: 'k',
      prompt: 'read a.txt',
      enableLocalTools: true,
      cwd: process.cwd(),
      readOnly: true,
      fetch: fetchMock,
    });
    expect(calls).toBe(2);
    expect(result.text).toBe('done');
  });
});

describe('apiAgent — think tag sanitization', () => {
  it('strips reasoning from text and surfaces it via thinking', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(openAiChat('<think>internal plan</think><subagent_report>completed: ok</subagent_report>')),
    ) as unknown as typeof fetch;

    const result = await runApiAgentTask({
      provider: OPENAI_PROVIDER,
      model: OPENAI_MODEL,
      apiKey: 'k',
      prompt: 'hi',
      fetch: fetchMock,
    });

    expect(result.text).toBe('<subagent_report>completed: ok</subagent_report>');
    expect(result.thinking).toBe('internal plan');
  });
});

describe('apiAgent — context overflow self-healing', () => {
  const historyMessages = [
    { role: 'system', content: 'SYS' },
    { role: 'user', content: 'read big.log' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [
        { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"big.log"}' } },
      ],
    },
    {
      role: 'tool',
      tool_call_id: 'call_1',
      // Multi-line so the compactor's head/tail folding keeps it large enough
      // for the context-overflow shrinker to have something to cut.
      content: Array.from({ length: 60 }, (_, index) => `line ${index} ${'y'.repeat(200)}`).join('\n'),
    },
    { role: 'user', content: 'summarize' },
  ];

  it('shrinks the oldest tool output and retries the same node once', async () => {
    const bodies: any[] = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')));
      if (bodies.length === 1) {
        return new Response('{"error":{"code":"context_length_exceeded"}}', { status: 400 });
      }
      return jsonResponse(openAiChat('summarized'));
    }) as unknown as typeof fetch;

    const result = await runApiAgentTask({
      provider: OPENAI_PROVIDER,
      model: OPENAI_MODEL,
      apiKey: 'k',
      prompt: 'summarize',
      messages: historyMessages as any,
      fetch: fetchMock,
    });

    expect(bodies).toHaveLength(2);
    expect(result.text).toBe('summarized');
    const toolMessage = (bodies[1].messages as Array<Record<string, unknown>>).find((m) => m.role === 'tool');
    expect(String(toolMessage?.content)).toContain('[truncated');
    expect(String(toolMessage?.content).length).toBeLessThan(2000);
  });

  it('throws context when the request is still too long after shrinking', async () => {
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls += 1;
      return new Response('This request is too large: too many tokens', { status: 413 });
    }) as unknown as typeof fetch;

    const error = await runApiAgentTask({
      provider: OPENAI_PROVIDER,
      model: OPENAI_MODEL,
      apiKey: 'k',
      prompt: 'summarize',
      messages: historyMessages as any,
      fetch: fetchMock,
    }).catch((e) => e);

    expect(calls).toBe(2);
    expect(error).toMatchObject({ code: 'context', status: 413 });
  });
});

describe('apiAgent — rate-limit header passthrough', () => {
  it('exposes parsed headers on the result and through onRateLimitHeaders', async () => {
    const seen: RateLimitInfo[] = [];
    const fetchMock = vi.fn(async () =>
      jsonResponse(openAiChat('ok'), {
        headers: {
          'x-ratelimit-limit-requests': '100',
          'x-ratelimit-remaining-requests': '42',
          'x-ratelimit-reset-requests': '30',
          'retry-after': '5',
        },
      }),
    ) as unknown as typeof fetch;

    const before = Date.now();
    const result = await runApiAgentTask({
      provider: OPENAI_PROVIDER,
      model: OPENAI_MODEL,
      apiKey: 'k',
      prompt: 'hi',
      fetch: fetchMock,
      onRateLimitHeaders: (info) => seen.push(info),
    });

    expect(result.rateLimit).toEqual({
      'x-ratelimit-limit-requests': '100',
      'x-ratelimit-remaining-requests': '42',
      'x-ratelimit-reset-requests': '30',
    });
    expect(result.rateLimitInfo).toMatchObject({ limit: 100, remaining: 42, retryAfterSec: 5 });
    expect(result.rateLimitInfo?.resetAt).toBeGreaterThanOrEqual(before + 30_000);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual(result.rateLimitInfo);
  });

  it('survives a throwing listener', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(openAiChat('ok'), { headers: { 'retry-after': '3' } }));
    const result = await runApiAgentTask({
      provider: OPENAI_PROVIDER,
      model: OPENAI_MODEL,
      apiKey: 'k',
      prompt: 'hi',
      fetch: fetchMock as unknown as typeof fetch,
      onRateLimitHeaders: () => {
        throw new Error('listener boom');
      },
    });
    expect(result.text).toBe('ok');
    expect(result.rateLimitInfo).toEqual({ retryAfterSec: 3 });
  });
});

describe('apiAgent — prompt caching wiring', () => {
  it('injects cache_control into the Anthropic system prompt by default', async () => {
    const bodies: any[] = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')));
      return jsonResponse({ content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 } });
    }) as unknown as typeof fetch;

    await runApiAgentTask({
      provider: ANTHROPIC_PROVIDER,
      model: ANTHROPIC_MODEL,
      apiKey: 'k',
      prompt: 'hi',
      messages: [
        { role: 'system', content: 'SYS-PROMPT' },
        { role: 'user', content: 'hello' },
      ],
      fetch: fetchMock,
    });

    const system = bodies[0].system as Array<Record<string, any>>;
    expect(Array.isArray(system)).toBe(true);
    expect(system[0].text).toContain('SYS-PROMPT');
    expect(system[0].cache_control).toEqual({ type: 'ephemeral' });
  });

  it('marks the last tool definition for Anthropic tool loops', async () => {
    const bodies: any[] = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')));
      return jsonResponse({ content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 } });
    }) as unknown as typeof fetch;

    await runApiAgentTask({
      provider: ANTHROPIC_PROVIDER,
      model: ANTHROPIC_MODEL,
      apiKey: 'k',
      prompt: 'inspect the workspace',
      enableLocalTools: true,
      cwd: process.cwd(),
      readOnly: true,
      fetch: fetchMock,
    });

    const tools = bodies[0].tools as Array<Record<string, any>>;
    expect(tools.length).toBeGreaterThan(0);
    expect(tools[tools.length - 1].cache_control).toEqual({ type: 'ephemeral' });
    expect(Array.isArray(bodies[0].system)).toBe(true);
  });

  it('can be disabled through promptCacheEnabled=false', async () => {
    const bodies: any[] = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')));
      return jsonResponse({ content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 } });
    }) as unknown as typeof fetch;

    await runApiAgentTask({
      provider: ANTHROPIC_PROVIDER,
      model: ANTHROPIC_MODEL,
      apiKey: 'k',
      prompt: 'hi',
      messages: [
        { role: 'system', content: 'SYS-PROMPT' },
        { role: 'user', content: 'hello' },
      ],
      promptCacheEnabled: false,
      fetch: fetchMock,
    });

    expect(typeof bodies[0].system).toBe('string');
    expect(bodies[0].system).toContain('SYS-PROMPT');
  });

  it('marks the system message for OpenRouter-Claude style endpoints', async () => {
    const bodies: any[] = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')));
      return jsonResponse(openAiChat('ok'));
    }) as unknown as typeof fetch;

    await runApiAgentTask({
      provider: {
        id: 'openrouter_claude',
        label: 'OpenRouter Claude',
        driver: 'api_agent',
        quota_driver: 'balance_api',
        api_format: 'openai',
        base_url: 'https://openrouter.ai/api/v1',
        models: [{ id: 'anthropic/claude-x', context_window: 200000 }],
      },
      model: { id: 'anthropic/claude-x', context_window: 200000 },
      apiKey: 'k',
      prompt: 'hi',
      messages: [
        { role: 'system', content: 'SYS-PROMPT' },
        { role: 'user', content: 'hello' },
      ],
      fetch: fetchMock,
    });

    const systemMessage = (bodies[0].messages as Array<Record<string, any>>).find((m) => m.role === 'system');
    expect(Array.isArray(systemMessage?.content)).toBe(true);
    expect(systemMessage?.content[0].cache_control).toEqual({ type: 'ephemeral' });
  });
});
