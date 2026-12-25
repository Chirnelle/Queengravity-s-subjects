/**
 * Tests for the stateless shared model discovery engine (plan-provider.md §1.2,
 * §3.1–3.4, §5.1 Phase 1). All network/DNS access goes through injected test
 * seams, so this suite is fully offline and deterministic.
 */
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_USD_TO_CNY,
  PROVIDER_DEFAULT_CURRENCY,
  normalizeCurrency,
  normalizeToUsd,
  officialCurrencyFor,
  checkedUrl,
  classifyIpAddress,
  isSafePublicHost,
  assertSafeTargetUrl,
  redactSecrets,
  resolveFormat,
  buildCandidateUrls,
  buildAuthHeaders,
  parseModelList,
  discoverModels,
  type RequestFn,
  type HttpResponse,
  type DnsLookup,
} from '../shared/modelDiscovery';

const PUBLIC_DNS: DnsLookup = async () => [{ address: '93.184.216.34', family: 4 }];

type RequestOptions = Parameters<RequestFn>[1];

function json(data: unknown, status = 200, headers: Record<string, string> = {}): HttpResponse {
  return {
    status,
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof data === 'string' ? data : JSON.stringify(data),
  };
}

function mockRequest(
  responder: (url: string, call: number, options: RequestOptions) => HttpResponse | Promise<HttpResponse>,
) {
  const calls: Array<{ url: string; options: RequestOptions }> = [];
  const fn: RequestFn = async (url, options) => {
    calls.push({ url, options });
    return responder(url, calls.length, options);
  };
  return { fn, calls };
}

// ───────────────────────────── Currency helpers ─────────────────────────────

describe('currency helpers', () => {
  it('uses the canonical USD/1M conversion constant', () => {
    expect(DEFAULT_USD_TO_CNY).toBe(7.2);
    expect(normalizeToUsd(7.2, 'CNY')).toBeCloseTo(1, 6);
    expect(normalizeToUsd(5, 'USD')).toBe(5);
  });

  it('normalizes currency aliases', () => {
    for (const value of ['cny', 'CNY', 'rmb', '¥', 'yuan', ' CNY ']) {
      expect(normalizeCurrency(value)).toBe('CNY');
    }
    for (const value of ['usd', 'USD', '', undefined, 'euro']) {
      expect(normalizeCurrency(value)).toBe('USD');
    }
  });

  it('resolves official display currency per provider (user decision 5)', () => {
    expect(officialCurrencyFor('deepseek')).toBe('CNY');
    expect(officialCurrencyFor('Zhipu')).toBe('CNY');
    expect(officialCurrencyFor('google-gemini')).toBe('USD');
    expect(officialCurrencyFor('OpenAI')).toBe('USD');
    expect(officialCurrencyFor(undefined)).toBe('USD');
    expect(PROVIDER_DEFAULT_CURRENCY.dashscope).toBe('CNY');
    expect(PROVIDER_DEFAULT_CURRENCY.openrouter).toBe('USD');
  });
});

// ───────────────────────────── URL / SSRF guards ─────────────────────────────

describe('checkedUrl', () => {
  it('normalizes fragments and keeps valid http(s) URLs', () => {
    const url = checkedUrl('https://api.example.com/v1/models?x=1#frag');
    expect(url.hash).toBe('');
    expect(url.search).toBe('?x=1');
    expect(url.toString()).toBe('https://api.example.com/v1/models?x=1');
  });

  it('rejects non-http(s) protocols and embedded credentials', () => {
    expect(() => checkedUrl('ftp://api.example.com')).toThrow(/HTTP\(S\)/);
    expect(() => checkedUrl('https://user:pass@api.example.com')).toThrow(/credentials/);
  });
});

describe('classifyIpAddress', () => {
  it('classifies IPv4 ranges', () => {
    expect(classifyIpAddress('127.0.0.1')).toBe('loopback');
    expect(classifyIpAddress('0.0.0.0')).toBe('loopback');
    expect(classifyIpAddress('10.1.2.3')).toBe('private');
    expect(classifyIpAddress('172.16.0.1')).toBe('private');
    expect(classifyIpAddress('172.31.255.255')).toBe('private');
    expect(classifyIpAddress('172.32.0.1')).toBe('public');
    expect(classifyIpAddress('192.168.1.50')).toBe('private');
    expect(classifyIpAddress('100.64.0.1')).toBe('private');
    expect(classifyIpAddress('169.254.169.254')).toBe('metadata');
    expect(classifyIpAddress('169.254.170.2')).toBe('metadata');
    expect(classifyIpAddress('169.254.10.10')).toBe('linklocal');
    expect(classifyIpAddress('8.8.8.8')).toBe('public');
    expect(classifyIpAddress('224.0.0.1')).toBe('invalid');
    expect(classifyIpAddress('999.1.1.1')).toBe('invalid');
  });

  it('classifies IPv6, hostnames and metadata aliases', () => {
    expect(classifyIpAddress('::1')).toBe('loopback');
    expect(classifyIpAddress('::ffff:169.254.169.254')).toBe('metadata');
    expect(classifyIpAddress('fd00::1')).toBe('private');
    expect(classifyIpAddress('fe80::1')).toBe('linklocal');
    expect(classifyIpAddress('metadata.google.internal')).toBe('metadata');
    expect(classifyIpAddress('localhost')).toBe('loopback');
    expect(classifyIpAddress('printer.lan')).toBe('private');
    expect(classifyIpAddress('whatever')).toBe('invalid');
  });
});

describe('isSafePublicHost', () => {
  it('accepts only public hosts', () => {
    expect(isSafePublicHost('api.openai.com')).toBe(true);
    expect(isSafePublicHost('8.8.8.8')).toBe(true);
    expect(isSafePublicHost('EXAMPLE.COM.')).toBe(true);
  });

  it('rejects local, private, metadata and malformed hosts', () => {
    for (const host of ['', 'localhost', 'api.local', 'host.internal', 'box.lan', '192.168.1.1', '169.254.169.254', 'foo', 'http://x']) {
      expect(isSafePublicHost(host)).toBe(false);
    }
  });
});

describe('assertSafeTargetUrl', () => {
  it('allows public https API hosts after DNS resolution', async () => {
    const result = await assertSafeTargetUrl('https://api.example.com/v1/models', {
      kind: 'api',
      dnsLookup: PUBLIC_DNS,
    });
    expect(result).toMatchObject({ ok: true, classes: ['public'] });
  });

  it('requires https for public API hosts but exempts loopback proxies', async () => {
    expect(await assertSafeTargetUrl('http://api.example.com/v1', { kind: 'api', dnsLookup: PUBLIC_DNS }))
      .toMatchObject({ ok: false, reason: 'https_required' });
    expect(await assertSafeTargetUrl('http://127.0.0.1:8080/v1', { kind: 'api' }))
      .toMatchObject({ ok: true, classes: ['loopback'] });
  });

  it('blocks private API targets by default, allows them only when explicitly permitted', async () => {
    expect(await assertSafeTargetUrl('https://10.0.0.5/v1', { kind: 'api', dnsLookup: PUBLIC_DNS }))
      .toMatchObject({ ok: false, reason: 'private_address_blocked' });
    expect(await assertSafeTargetUrl('https://10.0.0.5/v1', { kind: 'api', allowLan: true, dnsLookup: PUBLIC_DNS }))
      .toMatchObject({ ok: true, classes: ['private'] });
  });

  it('lets kind=local reach loopback and LAN private IPs (user decision 4)', async () => {
    expect(await assertSafeTargetUrl('http://127.0.0.1:11434', { kind: 'local' }))
      .toMatchObject({ ok: true, classes: ['loopback'] });
    expect(await assertSafeTargetUrl('http://192.168.1.50:11434', { kind: 'local' }))
      .toMatchObject({ ok: true, classes: ['private'] });
    expect(await assertSafeTargetUrl('http://192.168.1.50:11434', { kind: 'local', allowLan: false }))
      .toMatchObject({ ok: false, reason: 'private_address_blocked' });
  });

  it('never allows metadata / link-local, even for local + allowLan', async () => {
    expect(await assertSafeTargetUrl('http://169.254.169.254/latest/meta-data', { kind: 'local', allowLan: true }))
      .toMatchObject({ ok: false, reason: 'blocked_address' });
    expect(await assertSafeTargetUrl('https://169.254.169.254/', { kind: 'api', allowLan: true }))
      .toMatchObject({ ok: false, reason: 'blocked_address' });
  });

  it('rejects DNS rebinding to a metadata IP', async () => {
    const rebound: DnsLookup = async () => [{ address: '169.254.169.254', family: 4 }];
    expect(await assertSafeTargetUrl('https://rebound.example.com/v1', { kind: 'api', dnsLookup: rebound }))
      .toMatchObject({ ok: false, reason: 'blocked_address', classes: ['metadata'] });
  });

  it('reports DNS failures explicitly', async () => {
    expect(await assertSafeTargetUrl('https://api.example.com/v1', {
      kind: 'api',
      dnsLookup: async () => [],
    })).toMatchObject({ ok: false, reason: 'dns_no_addresses' });
    expect(await assertSafeTargetUrl('https://api.example.com/v1', {
      kind: 'api',
      dnsLookup: async () => { throw new Error('ENOTFOUND'); },
    })).toMatchObject({ ok: false, reason: 'dns_resolution_failed' });
  });

  it('rejects embedded credentials and unsupported protocols', async () => {
    expect(await assertSafeTargetUrl('https://u:p@api.example.com/v1', { kind: 'api' }))
      .toMatchObject({ ok: false, reason: 'embedded_credentials' });
    expect(await assertSafeTargetUrl('ftp://api.example.com/v1', { kind: 'api' }))
      .toMatchObject({ ok: false, reason: 'unsupported_protocol' });
    expect(await assertSafeTargetUrl('not a url', { kind: 'api' }))
      .toMatchObject({ ok: false, reason: 'invalid_url' });
  });
});

// ───────────────────────────── Redaction ─────────────────────────────

describe('redactSecrets', () => {
  it('scrubs explicitly supplied secrets', () => {
    expect(redactSecrets('key=ABCDEF123456', ['ABCDEF123456'])).toBe('key=***REDACTED***');
    expect(redactSecrets('key=AB', ['AB'])).toBe('key=AB'); // too short to be a secret
  });

  it('scrubs bearer, api-key headers and well-known key shapes', () => {
    expect(redactSecrets('Authorization: Bearer abc123XYZ')).toContain('Bearer ***REDACTED***');
    expect(redactSecrets('x-api-key: secretvalue123')).toContain('x-api-key: ***REDACTED***');
    expect(redactSecrets('x-goog-api-key: secretvalue123')).toContain('x-goog-api-key: ***REDACTED***');
    expect(redactSecrets('token sk-abcdefghijklmnop used')).not.toContain('sk-abcdefghijklmnop');
    expect(redactSecrets('token AIzaabcdefghijklmnop used')).not.toContain('AIzaabcdefghijklmnop');
  });
});

// ───────────────────────────── Format detection & URL candidates ─────────────────────────────

describe('resolveFormat', () => {
  it('honors an explicit format', () => {
    expect(resolveFormat('anthropic', 'https://anything', 'openai')).toBe('anthropic');
  });

  it('detects auto format from hint and host', () => {
    expect(resolveFormat('auto', 'https://x.test', 'ollama')).toBe('ollama');
    expect(resolveFormat('auto', 'https://x.test', 'claude-3')).toBe('anthropic');
    expect(resolveFormat('auto', 'https://x.test', 'gemini')).toBe('google');
    expect(resolveFormat('auto', 'https://x.test', 'generic')).toBe('openai');
    expect(resolveFormat('auto', 'http://ollama:11434')).toBe('ollama');
    expect(resolveFormat('auto', 'https://generativelanguage.googleapis.com')).toBe('google');
    expect(resolveFormat('auto', 'https://api.anthropic.com')).toBe('anthropic');
  });
});

describe('buildCandidateUrls', () => {
  it('builds OpenAI v1/models then /models fallback, or just /models for versioned bases', () => {
    expect(buildCandidateUrls('http://127.0.0.1:9000', 'openai')).toEqual([
      'http://127.0.0.1:9000/v1/models',
      'http://127.0.0.1:9000/models',
    ]);
    expect(buildCandidateUrls('http://127.0.0.1:9000/v1', 'openai')).toEqual([
      'http://127.0.0.1:9000/v1/models',
    ]);
  });

  it('normalizes a chat-completions suffix before appending /models', () => {
    expect(buildCandidateUrls('https://api.example.com/v1/chat/completions', 'openai')).toEqual([
      'https://api.example.com/v1/models',
    ]);
  });

  it('builds Ollama /api/tags candidates', () => {
    expect(buildCandidateUrls('http://127.0.0.1:11434', 'ollama')).toEqual([
      'http://127.0.0.1:11434/api/tags',
      'http://127.0.0.1:11434/v1/models',
    ]);
  });

  it('builds Anthropic and Google versioned endpoints', () => {
    expect(buildCandidateUrls('https://api.anthropic.com', 'anthropic')).toEqual([
      'https://api.anthropic.com/v1/models',
    ]);
    expect(buildCandidateUrls('https://generativelanguage.googleapis.com', 'google')).toEqual([
      'https://generativelanguage.googleapis.com/v1beta/models',
    ]);
  });

  it('stays deduplicated and bounded to 3 candidates', () => {
    for (const format of ['openai', 'anthropic', 'google', 'ollama'] as const) {
      const urls = buildCandidateUrls('http://127.0.0.1:9000/ollama/prefix', format);
      expect(urls.length).toBeLessThanOrEqual(3);
      expect(new Set(urls).size).toBe(urls.length);
    }
    expect(buildCandidateUrls('https://dashscope.aliyuncs.com/v1', 'openai', 'dashscope')[0]).toContain('api/v1/models');
  });
});

describe('buildAuthHeaders', () => {
  it('emits no empty Bearer header for unauthenticated servers', () => {
    expect(buildAuthHeaders('openai')).toEqual({ Accept: 'application/json' });
    expect(buildAuthHeaders('openai', 'none').Authorization).toBeUndefined();
  });

  it('uses the format-specific credential header', () => {
    expect(buildAuthHeaders('openai', 'sk-abc').Authorization).toBe('Bearer sk-abc');
    expect(buildAuthHeaders('anthropic', 'sk-ant')['x-api-key']).toBe('sk-ant');
    expect(buildAuthHeaders('anthropic', 'sk-ant')['anthropic-version']).toBe('2023-06-01');
    expect(buildAuthHeaders('google', 'AIza')['x-goog-api-key']).toBe('AIza');
    expect(buildAuthHeaders('google', 'AIza').Authorization).toBeUndefined();
  });

  it('includes custom headers but refuses reserved and invalid ones', () => {
    expect(buildAuthHeaders('openai', undefined, { 'x-project': 'p' })['x-project']).toBe('p');
    expect(() => buildAuthHeaders('openai', undefined, { Host: 'evil' })).toThrow(/Reserved/);
    expect(() => buildAuthHeaders('openai', undefined, { 'Bad Header': 'x' })).toThrow();
  });
});

// ───────────────────────────── Parsing ─────────────────────────────

describe('parseModelList', () => {
  it('parses OpenAI-shaped payloads', () => {
    const models = parseModelList(
      { object: 'list', data: [{ id: 'gpt-4.1', context_window: 1047576, owned_by: 'openai' }] },
      'openai',
    );
    expect(models).toEqual([{ id: 'gpt-4.1', contextWindow: 1047576 }]);
  });

  it('parses Anthropic-shaped payloads', () => {
    const models = parseModelList(
      { data: [{ id: 'claude-3-5-sonnet-20241022', display_name: 'Claude 3.5 Sonnet', context_window: 200000, max_output_tokens: 8192 }] },
      'anthropic',
    );
    expect(models[0]).toMatchObject({
      id: 'claude-3-5-sonnet-20241022',
      displayName: 'Claude 3.5 Sonnet',
      contextWindow: 200000,
      maxOutputTokens: 8192,
    });
  });

  it('parses Google payloads and strips the models/ prefix', () => {
    const models = parseModelList(
      { models: [{ name: 'models/gemini-2.5-pro', inputTokenLimit: 1048576, outputTokenLimit: 65536 }] },
      'google',
    );
    expect(models[0]).toMatchObject({ id: 'gemini-2.5-pro', contextWindow: 1048576, maxOutputTokens: 65536 });
  });

  it('parses Ollama /api/tags payloads using name/model', () => {
    const models = parseModelList(
      { models: [{ name: 'llama3.2', model: 'llama3.2:latest', details: { parameter_size: '3B' } }] },
      'ollama',
    );
    expect(models[0]).toMatchObject({ id: 'llama3.2' });
  });

  it('parses OpenRouter payloads with pricing and capability metadata', () => {
    const models = parseModelList(
      {
        data: [{
          id: 'openai/gpt-4o',
          pricing: { prompt: '0.0000025', completion: '0.00001', input_cache_read: '0.00000125' },
          top_provider: { context_length: 128000, max_completion_tokens: 16384 },
          input_modalities: ['text', 'image'],
          supported_parameters: ['reasoning_effort'],
        }],
      },
      'openai',
    );
    expect(models[0]).toMatchObject({
      id: 'openai/gpt-4o',
      contextWindow: 128000,
      maxOutputTokens: 16384,
      supportsVision: true,
      supportsThinking: true,
    });
    expect(models[0].pricing).toMatchObject({
      promptUsd: 2.5,
      completionUsd: 10,
      cacheReadUsd: 1.25,
      currency: 'USD',
    });
  });

  it('supports alternative wrappers, deduplicates ids and skips junk', () => {
    expect(parseModelList([{ id: 'a' }, { id: 'a' }, null, 3], 'openai').map((m) => m.id)).toEqual(['a']);
    expect(parseModelList({ items: [{ id: 'i' }] }, 'openai')[0].id).toBe('i');
    expect(parseModelList({ result: [{ id: 'r' }] }, 'openai')[0].id).toBe('r');
    expect(parseModelList({ output: { models: [{ id: 'o' }] } }, 'openai')[0].id).toBe('o');
    expect(parseModelList(null, 'openai')).toEqual([]);
  });

  it('extracts pricing from direct USD/1M fields and converts CNY pricing objects', () => {
    const direct = parseModelList([{ id: 'x', price_per_1m_in: 1, price_per_1m_out: 3 }], 'openai')[0];
    expect(direct.pricing).toMatchObject({ promptUsd: 1, completionUsd: 3, rawPrompt: 1 });

    const cny = parseModelList(
      [{ id: 'y', currency: 'CNY', pricing: { input: '0.0000072', output: '0.0000108' } }],
      'openai',
    )[0];
    expect(cny.pricing).toMatchObject({ currency: 'CNY', rawPrompt: 7.2 });
    expect(cny.pricing!.promptUsd).toBeCloseTo(1, 6);
    expect(cny.pricing!.completionUsd).toBeCloseTo(1.5, 6);

    expect(parseModelList([{ id: 'free' }], 'openai')[0].pricing).toBeUndefined();
  });
});

// ───────────────────────────── discoverModels integration ─────────────────────────────

describe('discoverModels — protocol detection and parsing', () => {
  it('discovers OpenAI models and omits auth when no key is supplied', async () => {
    const { fn, calls } = mockRequest(() => json({ object: 'list', data: [{ id: 'gpt-4.1', context_window: 1047576 }] }));
    const result = await discoverModels({
      baseUrl: 'http://127.0.0.1:9000/v1',
      apiFormat: 'openai',
      kind: 'local',
      requestFn: fn,
    });
    expect(result.ok).toBe(true);
    expect(result.resolvedFormat).toBe('openai');
    expect(result.resolvedUrl).toBe('http://127.0.0.1:9000/v1/models');
    expect(result.models[0]).toMatchObject({ id: 'gpt-4.1', contextWindow: 1047576 });
    expect(calls[0].options.headers.Authorization).toBeUndefined();
  });

  it('discovers Anthropic models with the format-specific headers', async () => {
    const { fn, calls } = mockRequest(() => json({ data: [{ id: 'claude-3-5-sonnet' }], has_more: false }));
    const result = await discoverModels({
      baseUrl: 'http://127.0.0.1:9000',
      apiFormat: 'anthropic',
      apiKey: 'sk-ant-secret',
      kind: 'local',
      requestFn: fn,
    });
    expect(result.ok).toBe(true);
    expect(result.resolvedUrl).toBe('http://127.0.0.1:9000/v1/models');
    expect(calls[0].options.headers['x-api-key']).toBe('sk-ant-secret');
    expect(calls[0].options.headers['anthropic-version']).toBe('2023-06-01');
    expect(calls[0].options.headers.Authorization).toBeUndefined();
  });

  it('discovers Google models with x-goog-api-key', async () => {
    const { fn, calls } = mockRequest(() => json({ models: [{ name: 'models/gemini-2.5-pro' }] }));
    const result = await discoverModels({
      baseUrl: 'http://127.0.0.1:9000',
      apiFormat: 'google',
      apiKey: 'AIza-test-key',
      kind: 'local',
      requestFn: fn,
    });
    expect(result.ok).toBe(true);
    expect(result.resolvedFormat).toBe('google');
    expect(result.resolvedUrl).toBe('http://127.0.0.1:9000/v1beta/models');
    expect(result.models[0].id).toBe('gemini-2.5-pro');
    expect(calls[0].options.headers['x-goog-api-key']).toBe('AIza-test-key');
  });

  it('discovers Ollama models via /api/tags', async () => {
    const { fn } = mockRequest(() => json({ models: [{ name: 'llama3.2', model: 'llama3.2:latest' }] }));
    const result = await discoverModels({
      baseUrl: 'http://127.0.0.1:11434',
      apiFormat: 'ollama',
      kind: 'local',
      requestFn: fn,
    });
    expect(result.ok).toBe(true);
    expect(result.resolvedUrl).toBe('http://127.0.0.1:11434/api/tags');
    expect(result.models[0].id).toBe('llama3.2');
  });

  it('discovers OpenRouter models with provider pricing via a public https host', async () => {
    const { fn } = mockRequest(() => json({
      data: [{ id: 'openai/gpt-4o', pricing: { prompt: '0.0000025', completion: '0.00001' } }],
    }));
    const result = await discoverModels({
      baseUrl: 'https://openrouter.ai/api/v1',
      apiFormat: 'openai',
      providerHint: 'openrouter',
      kind: 'api',
      dnsLookup: PUBLIC_DNS,
      requestFn: fn,
    });
    expect(result.ok).toBe(true);
    expect(result.resolvedUrl).toBe('https://openrouter.ai/api/v1/models');
    expect(result.hasPricing).toBe(true);
    expect(result.models[0].pricing).toMatchObject({ promptUsd: 2.5, completionUsd: 10 });
  });

  it('auto-detects the format from the provider hint', async () => {
    const { fn } = mockRequest(() => json({ models: [{ name: 'qwen2.5' }] }));
    const result = await discoverModels({
      baseUrl: 'http://127.0.0.1:11434',
      apiFormat: 'auto',
      providerHint: 'ollama',
      kind: 'local',
      requestFn: fn,
    });
    expect(result.resolvedFormat).toBe('ollama');
    expect(result.ok).toBe(true);
  });
});

describe('discoverModels — pagination and budgets', () => {
  it('follows Google nextPageToken across pages', async () => {
    const { fn, calls } = mockRequest((url) =>
      url.includes('nextPageToken')
        ? json({ models: [{ name: 'models/b' }] })
        : json({ models: [{ name: 'models/a' }], nextPageToken: 'p2' }),
    );
    const result = await discoverModels({
      baseUrl: 'http://127.0.0.1:9000',
      apiFormat: 'google',
      kind: 'local',
      requestFn: fn,
    });
    expect(result.ok).toBe(true);
    expect(result.models.map((m) => m.id)).toEqual(['a', 'b']);
    expect(calls).toHaveLength(2);
    expect(calls[1].url).toContain('nextPageToken=p2');
  });

  it('follows Anthropic after_id pagination', async () => {
    const { fn, calls } = mockRequest((url) =>
      url.includes('after_id')
        ? json({ data: [{ id: 'b' }], has_more: false })
        : json({ data: [{ id: 'a' }], has_more: true, last_id: 'cursor-1' }),
    );
    const result = await discoverModels({
      baseUrl: 'http://127.0.0.1:9000',
      apiFormat: 'anthropic',
      kind: 'local',
      requestFn: fn,
    });
    expect(result.models.map((m) => m.id)).toEqual(['a', 'b']);
    expect(calls[1].url).toContain('after_id=cursor-1');
  });

  it('warns and stops when a provider repeats a pagination cursor', async () => {
    const { fn } = mockRequest(() => json({ data: [{ id: 'a' }], nextPageToken: 'same' }));
    const result = await discoverModels({
      baseUrl: 'http://127.0.0.1:9000',
      apiFormat: 'openai',
      kind: 'local',
      requestFn: fn,
    });
    expect(result.warnings).toContain('Provider repeated a pagination cursor');
    expect(result.models).toHaveLength(1);
  });

  it('stops at the 30-second time budget', async () => {
    let tick = 0;
    const { fn } = mockRequest((url) =>
      url.includes('nextPageToken')
        ? json({ data: [{ id: 'b' }] })
        : json({ data: [{ id: 'a' }], nextPageToken: 'p2' }),
    );
    const result = await discoverModels({
      baseUrl: 'http://127.0.0.1:9000',
      apiFormat: 'openai',
      kind: 'local',
      requestFn: fn,
      now: () => tick++ * 20000,
    });
    expect(result.warnings).toContain('Model discovery exceeded its 30-second time budget');
    expect(result.models.map((m) => m.id)).toEqual(['a']);
  });

  it('caps pagination at 50 pages', async () => {
    const { fn, calls } = mockRequest((_url, call) =>
      json({ data: [{ id: `m${call}` }], nextPageToken: `p${call}` }),
    );
    const result = await discoverModels({
      baseUrl: 'http://127.0.0.1:9000',
      apiFormat: 'openai',
      kind: 'local',
      requestFn: fn,
    });
    expect(calls).toHaveLength(51); // 50 parsed pages, plus one fetch for the next cursor
    expect(result.models).toHaveLength(50);
  });
});

describe('discoverModels — transport limits and candidate fallback', () => {
  it('passes default timeout and 8MB maxBytes to the transport', async () => {
    const { fn, calls } = mockRequest(() => json({ data: [] }));
    await discoverModels({ baseUrl: 'http://127.0.0.1:9000/v1', apiFormat: 'openai', kind: 'local', requestFn: fn });
    expect(calls[0].options.timeoutMs).toBe(12000);
    expect(calls[0].options.maxBytes).toBe(8 * 1024 * 1024);
  });

  it('honors caller-supplied timeout and size cap', async () => {
    const { fn, calls } = mockRequest(() => json({ data: [] }));
    await discoverModels({
      baseUrl: 'http://127.0.0.1:9000/v1',
      apiFormat: 'openai',
      kind: 'local',
      requestFn: fn,
      timeoutMs: 1234,
      maxBytes: 999,
    });
    expect(calls[0].options.timeoutMs).toBe(1234);
    expect(calls[0].options.maxBytes).toBe(999);
  });

  it('records a size-cap/timeout transport error as a warning and tries the next candidate', async () => {
    const { fn } = mockRequest((_url, call) =>
      call === 1
        ? Promise.reject(new Error('Response exceeds 8388608 bytes'))
        : json({ data: [{ id: 'fallback' }] }),
    );
    const result = await discoverModels({
      baseUrl: 'http://127.0.0.1:9000',
      apiFormat: 'openai',
      kind: 'local',
      requestFn: fn,
    });
    expect(result.ok).toBe(true);
    expect(result.models[0].id).toBe('fallback');
    expect(result.warnings[0]).toContain('exceeds');
  });

  it('falls back to the next candidate on 404 and aborts on 401/403', async () => {
    const fallback = mockRequest((_url, call) => call === 1 ? json({}, 404) : json({ data: [{ id: 'x' }] }));
    const fallbackResult = await discoverModels({
      baseUrl: 'http://127.0.0.1:9000',
      apiFormat: 'openai',
      kind: 'local',
      requestFn: fallback.fn,
    });
    expect(fallbackResult.ok).toBe(true);
    expect(fallbackResult.resolvedUrl).toBe('http://127.0.0.1:9000/models');
    expect(fallbackResult.warnings[0]).toContain('HTTP 404');

    const auth = mockRequest(() => json({}, 401));
    const authResult = await discoverModels({
      baseUrl: 'http://127.0.0.1:9000',
      apiFormat: 'openai',
      kind: 'local',
      requestFn: auth.fn,
    });
    expect(authResult.ok).toBe(false);
    expect(authResult.error).toMatchObject({ code: 'auth_failed', status: 401 });
    expect(auth.calls).toHaveLength(1); // must not scrape further candidates
  });

  it('reports invalid JSON without throwing', async () => {
    const { fn } = mockRequest(() => ({ status: 200, headers: {}, body: '<html>not json</html>' }));
    const result = await discoverModels({
      baseUrl: 'http://127.0.0.1:9000/v1',
      apiFormat: 'openai',
      kind: 'local',
      requestFn: fn,
    });
    expect(result.ok).toBe(false);
    expect(result.warnings.some((w) => w.includes('Invalid JSON'))).toBe(true);
  });
});

describe('discoverModels — redirect safety, SSRF and redaction', () => {
  const publicBase = {
    baseUrl: 'https://api.example.com/v1',
    apiFormat: 'openai' as const,
    kind: 'api' as const,
    dnsLookup: PUBLIC_DNS,
  };

  it('follows same-origin redirects (up to 2 hops)', async () => {
    const { fn, calls } = mockRequest((_url, call) =>
      call === 1
        ? json({}, 302, { location: 'https://api.example.com/v1/models-final' })
        : json({ data: [{ id: 'x' }] }),
    );
    const result = await discoverModels({ ...publicBase, requestFn: fn });
    expect(result.ok).toBe(true);
    expect(result.resolvedUrl).toBe('https://api.example.com/v1/models-final');
    expect(calls).toHaveLength(2);
  });

  it('refuses cross-origin redirects without ever contacting the target', async () => {
    const { fn, calls } = mockRequest((_url, call) =>
      call === 1
        ? json({}, 302, { location: 'https://evil.example.org/steal' })
        : json({ data: [{ id: 'x' }] }),
    );
    const result = await discoverModels({ ...publicBase, requestFn: fn });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('cross_origin_redirect');
    expect(calls).toHaveLength(1);
    expect(calls.every((c) => !c.url.includes('evil.example.org'))).toBe(true);
  });

  it('stops after too many redirects and rejects malformed locations', async () => {
    const many = mockRequest(() => json({}, 302, { location: 'https://api.example.com/v1/hop' }));
    expect((await discoverModels({ ...publicBase, requestFn: many.fn })).error?.code).toBe('too_many_redirects');
    expect(many.calls).toHaveLength(3);

    const bad = mockRequest(() => json({}, 302, { location: 'http://' }));
    expect((await discoverModels({ ...publicBase, requestFn: bad.fn })).error?.code).toBe('invalid_redirect');
  });

  it('rejects a blocked initial target before issuing any request', async () => {
    const { fn, calls } = mockRequest(() => json({ data: [] }));
    const result = await discoverModels({
      baseUrl: 'http://169.254.169.254/v1',
      apiFormat: 'openai',
      kind: 'local',
      allowLan: true,
      requestFn: fn,
    });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('blocked_target');
    expect(calls).toHaveLength(0);
  });

  it('redacts supplied credentials from all outbound warning text', async () => {
    const secret = 'TOPSECRET12345';
    const { fn } = mockRequest(() => Promise.reject(new Error(`upstream failed with ${secret}`)));
    const result = await discoverModels({
      baseUrl: 'http://127.0.0.1:9000/v1',
      apiFormat: 'openai',
      kind: 'local',
      apiKey: 'none',
      customHeaders: { 'x-project': secret },
      requestFn: fn,
    });
    expect(result.ok).toBe(false);
    expect(result.warnings.some((w) => w.includes('***REDACTED***'))).toBe(true);
    expect(result.warnings.every((w) => !w.includes(secret))).toBe(true);
  });

  it('returns a structured error for an invalid base URL', async () => {
    const { fn, calls } = mockRequest(() => json({ data: [] }));
    const result = await discoverModels({
      baseUrl: 'ftp://api.example.com/v1',
      apiFormat: 'openai',
      requestFn: fn,
    });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('discovery_error');
    expect(calls).toHaveLength(0);
  });
});

describe('discoverModels — Cloudflare Workers AI native catalog', () => {
  const accountId = '0123456789abcdef0123456789abcdef';
  const baseUrl = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/v1`;
  const expectedUrl = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/models/search?format=openrouter&task=Text%20Generation&per_page=100&page=1`;
  const cloudflareBase = {
    baseUrl,
    apiFormat: 'auto' as const,
    providerHint: 'cloudflare_workers_ai',
    dnsLookup: PUBLIC_DNS,
  };

  it('requests the native models/search endpoint and parses result[].name for Text Generation only', async () => {
    const { fn, calls } = mockRequest(() =>
      json({
        success: true,
        result: [
          {
            name: 'models/@cf/meta/llama-3.1-8b-instruct',
            id: 'should-not-win',
            task: { name: 'Text Generation' },
            contextWindow: 128000,
          },
          {
            name: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
            id: 'also-ignored',
            task: { name: 'Text Generation' },
          },
          {
            name: '@cf/stabilityai/stable-diffusion-xl-base-1.0',
            task: { name: 'Text-to-Image' },
          },
          { id: 'no-name', task: { name: 'Text Generation' } },
        ],
      }),
    );
    const result = await discoverModels({ ...cloudflareBase, requestFn: fn });
    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(expectedUrl);
    expect(result.resolvedUrl).toBe(expectedUrl);
    expect(result.models.map((m) => m.id)).toEqual([
      '@cf/meta/llama-3.1-8b-instruct',
      '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
    ]);
    expect(result.models[0].contextWindow).toBe(128000);
  });

  it('fails with cloudflare_error when the native response has success:false', async () => {
    const { fn, calls } = mockRequest(() =>
      json({ success: false, errors: [{ code: 10000, message: 'invalid account' }] }),
    );
    const result = await discoverModels({ ...cloudflareBase, requestFn: fn });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('cloudflare_error');
    expect(result.models).toEqual([]);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(expectedUrl);
  });
});
