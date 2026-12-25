/**
 * Tests for the layered pricing catalog (plan-provider.md §4.1–4.4, §5.1).
 * Network, filesystem and clock are injected; no real I/O or secrets.
 */
import { describe, expect, it } from 'vitest';
import * as path from 'node:path';
import {
  DEFAULT_USD_TO_CNY,
  DISK_TTL_MS,
  MEMORY_TTL_MS,
  MODELS_DEV_MAX_BYTES,
  MODELS_DEV_TIMEOUT_MS,
  MODELS_DEV_URL,
  PRICING_CACHE_FILENAME,
  PRICING_STALE_WARNING,
  PricingCatalog,
  emptyPricingState,
  fromModelPricing,
  normalizeModelId,
  parseModelsDevCatalog,
  pricingKey,
  resolvePricing,
  toProviderModelPriceFields,
  type PricingFs,
  type PricingRecord,
} from '../hub/pricingCatalog';
import type { DnsLookup, HttpResponse, ModelPricing, RequestFn } from '../shared/modelDiscovery';

const HUB_DIR = '/hub';
const CACHE_PATH = path.join(HUB_DIR, PRICING_CACHE_FILENAME);
const T0 = 1_700_000_000_000;
const PUBLIC_DNS: DnsLookup = async () => [{ address: '93.184.216.34', family: 4 }];

const MODELS_DEV_PAYLOAD = {
  openai: {
    models: {
      'gpt-4o': { cost: { input: 0.0025, output: 0.01, cache_read: 0.00125 }, limit: { context: 128000 } },
      'gpt-4o-mini': { cost: { input: 0.00015, output: 0.0006 }, limit: { context: 128000 } },
    },
  },
  deepseek: {
    models: {
      'deepseek-chat': { cost: { input: 0.002, output: 0.008 }, limit: { context: 64000 } },
    },
  },
};

function json(data: unknown, status = 200, headers: Record<string, string> = {}): HttpResponse {
  return { status, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(data) };
}

type RequestOptions = Parameters<RequestFn>[1];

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

function makeFs(initial: Record<string, string> = {}) {
  const files = new Map<string, string>(Object.entries(initial));
  const writes: Array<{ file: string; data: string; options?: { mode?: number; flag?: string } }> = [];
  const fs: PricingFs = {
    readFile: async (file) => {
      const value = files.get(file);
      if (value === undefined) throw new Error('ENOENT');
      return value;
    },
    writeFile: async (file, data, options) => {
      writes.push({ file, data, options });
      files.set(file, data);
    },
    mkdir: async () => {},
    rename: async (from, to) => {
      const value = files.get(from);
      if (value === undefined) throw new Error('ENOENT');
      files.delete(from);
      files.set(to, value);
    },
    unlink: async (file) => {
      files.delete(file);
    },
    exists: async (file) => files.has(file),
  };
  return { fs, files, writes };
}

function clock(start = T0) {
  let time = start;
  return {
    now: () => time,
    advance: (ms: number) => { time += ms; },
    set: (value: number) => { time = value; },
  };
}

function record(overrides: Partial<PricingRecord> = {}): PricingRecord {
  return {
    promptUsd: 2,
    completionUsd: 8,
    currency: 'USD',
    source: 'models_dev',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function cachedFile(fetchedAt: number, entries: Record<string, PricingRecord> = {}) {
  return JSON.stringify({ version: 1, fetchedAt, entries, manual: {}, stale: false });
}

function newCatalog(opts: {
  now?: () => number;
  files?: Record<string, string>;
  responder?: (url: string, call: number, options: RequestOptions) => HttpResponse | Promise<HttpResponse>;
  dns?: DnsLookup;
  secrets?: Array<string | undefined>;
} = {}) {
  const c = clock();
  const req = mockRequest(opts.responder ?? (() => json(MODELS_DEV_PAYLOAD)));
  const fsMock = makeFs(opts.files);
  const catalog = new PricingCatalog(HUB_DIR, {
    now: opts.now ?? c.now,
    fs: fsMock.fs,
    requestFn: req.fn,
    dnsLookup: opts.dns ?? PUBLIC_DNS,
    ...(opts.secrets ? { secrets: opts.secrets } : {}),
  });
  return { catalog, fs: fsMock, req, c };
}

const L1_PRICING: ModelPricing = {
  promptUsd: 2,
  completionUsd: 8,
  rawPrompt: 2,
  rawCompletion: 8,
  currency: 'USD',
};

// ───────────────────────────── Layering ─────────────────────────────

describe('layered pricing precedence', () => {
  it('resolves L0 manual > L1 provider API > L2 models.dev', () => {
    const state = emptyPricingState();
    state.entries = parseModelsDevCatalog(MODELS_DEV_PAYLOAD, T0);
    const l2Key = pricingKey('openai', 'gpt-4o');
    expect(state.entries[l2Key]).toMatchObject({ promptUsd: 0.0025, source: 'models_dev' });

    expect(resolvePricing({ id: 'gpt-4o', providerHint: 'openai' }, state)?.source).toBe('models_dev');

    const withL1 = resolvePricing({ id: 'gpt-4o', providerHint: 'openai', pricing: L1_PRICING }, state);
    expect(withL1?.source).toBe('provider_api');
    expect(withL1?.record.promptUsd).toBe(2);

    state.manual[l2Key] = record({ source: 'manual', promptUsd: 1, completionUsd: 4 });
    const withL0 = resolvePricing({ id: 'gpt-4o', providerHint: 'openai', pricing: L1_PRICING }, state);
    expect(withL0?.source).toBe('manual');
    expect(withL0?.record.promptUsd).toBe(1);
    expect(withL0?.stale).toBe(false);
  });

  it('converts provider-embedded pricing into a canonical provider_api record', () => {
    const converted = fromModelPricing(L1_PRICING, 'openai', 'https://openrouter.ai/api/v1/models', T0);
    expect(converted).toMatchObject({
      source: 'provider_api',
      promptUsd: 2,
      completionUsd: 8,
      currency: 'USD',
      sourceUrl: 'https://openrouter.ai/api/v1/models',
    });
    expect(fromModelPricing({ currency: 'USD' }, 'openai')).toBeUndefined();
  });

  it('matches provider-prefixed model ids against models.dev keys', () => {
    const state = emptyPricingState();
    state.entries = parseModelsDevCatalog(MODELS_DEV_PAYLOAD, T0);
    const resolved = resolvePricing({ id: 'openai/gpt-4o', providerHint: 'openrouter', pricing: L1_PRICING }, state);
    expect(resolved?.source).toBe('provider_api');
    const withoutL1 = resolvePricing({ id: 'openai/gpt-4o', providerHint: 'openrouter' }, state);
    expect(withoutL1?.source).toBe('models_dev');
    expect(withoutL1?.record.promptUsd).toBe(0.0025);
  });

  it('keeps manual overrides authoritative across refresh and supports clearing', async () => {
    const { catalog } = newCatalog();
    await catalog.refresh();
    await catalog.setManualOverride('openai', 'gpt-4o', { promptUsd: 1.5, completionUsd: 6 });
    expect(catalog.resolve({ id: 'gpt-4o', providerHint: 'openai' })?.source).toBe('manual');

    await catalog.refresh({ force: true });
    expect(catalog.resolve({ id: 'gpt-4o', providerHint: 'openai' })?.record.promptUsd).toBe(1.5);

    expect(await catalog.clearManualOverride('openai', 'gpt-4o')).toBe(true);
    expect(await catalog.clearManualOverride('openai', 'gpt-4o')).toBe(false);
    expect(catalog.resolve({ id: 'gpt-4o', providerHint: 'openai' })?.source).toBe('models_dev');
  });

  it('normalizes model ids and keys', () => {
    expect(normalizeModelId(' models/GPT-4o ')).toBe('gpt-4o');
    expect(normalizeModelId('openai/gpt-4o', 'openai')).toBe('gpt-4o');
    expect(pricingKey('DeepSeek', ' DeepSeek-Chat ')).toBe('deepseek:deepseek-chat');
    expect(Object.keys(parseModelsDevCatalog({}, T0))).toEqual([]);
  });

  it('resolves provider hint aliases for Google AI Studio and OpenCode', () => {
    const state = emptyPricingState();
    state.entries = parseModelsDevCatalog({
      google: { models: { 'gemini-2.5-flash': { cost: { input: 0.001, output: 0.004 } } } },
      opencode_go: { models: { 'test-model': { cost: { input: 0.0005, output: 0.002 } } } },
    }, T0);
    const g1 = resolvePricing({ id: 'gemini-2.5-flash', providerHint: 'google_ai_studio' }, state);
    expect(g1?.source).toBe('models_dev');
    expect(g1?.record.promptUsd).toBe(0.001);
    const g2 = resolvePricing({ id: 'gemini-2.5-flash', providerHint: 'google_gemini' }, state);
    expect(g2?.source).toBe('models_dev');
    const oc = resolvePricing({ id: 'test-model', providerHint: 'opencode' }, state);
    expect(oc?.source).toBe('models_dev');
    expect(oc?.record.promptUsd).toBe(0.0005);
    state.manual[pricingKey('google_ai_studio', 'gemini-2.5-flash')] = record({ source: 'manual', promptUsd: 9, completionUsd: 18 });
    const g3 = resolvePricing({ id: 'gemini-2.5-flash', providerHint: 'google_ai_studio' }, state);
    expect(g3?.source).toBe('manual');
    expect(g3?.record.promptUsd).toBe(9);
  });
});

// ───────────────────────────── TTLs and cache ─────────────────────────────

describe('memory and disk cache TTLs', () => {
  it('uses the memory cache for 5 minutes and refetches after it expires', async () => {
    const { catalog, req, c } = newCatalog();
    expect((await catalog.refresh()).status).toBe('updated');
    c.advance(MEMORY_TTL_MS - 1_000);
    expect((await catalog.refresh()).status).toBe('fresh');
    expect(req.calls).toHaveLength(1);
    c.advance(2_000);
    expect((await catalog.refresh()).status).toBe('updated');
    expect(req.calls).toHaveLength(2);
  });

  it('loads a fresh 24h disk cache but marks an expired one stale while retaining prices', async () => {
    const entryKey = pricingKey('openai', 'gpt-4o');
    const entries = { [entryKey]: record() };
    const fresh = newCatalog({ files: { [CACHE_PATH]: cachedFile(T0 - DISK_TTL_MS + 1_000, entries) } });
    const freshState = await fresh.catalog.load();
    expect(freshState.stale).toBe(false);
    expect(freshState.entries[entryKey].promptUsd).toBe(2);

    const expired = newCatalog({ files: { [CACHE_PATH]: cachedFile(T0 - DISK_TTL_MS - 1_000, entries) } });
    const staleState = await expired.catalog.load();
    expect(staleState.stale).toBe(true);
    expect(staleState.entries[entryKey].promptUsd).toBe(2);
    expect(expired.catalog.resolve({ id: 'gpt-4o', providerHint: 'openai' })?.stale).toBe(true);
  });

  it('writes the disk cache atomically via temp file + rename', async () => {
    const { catalog, fs } = newCatalog();
    await catalog.refresh();
    expect(fs.files.has(CACHE_PATH)).toBe(true);
    expect(fs.writes).toHaveLength(1);
    expect(fs.writes[0].file).toMatch(/\.tmp$/);
    expect(fs.writes[0].options).toMatchObject({ mode: 0o600, flag: 'wx' });
    const persisted = JSON.parse(fs.files.get(CACHE_PATH)!);
    expect(persisted.fetchedAt).toBe(T0);
    expect(Object.keys(persisted.entries).length).toBeGreaterThan(0);
  });

  it('reuses the catalog on HTTP 304 with If-None-Match and keeps the ETag', async () => {
    const { catalog, req } = newCatalog({
      responder: (_url, call) =>
        call === 1
          ? json(MODELS_DEV_PAYLOAD, 200, { etag: 'W/"pricing-v1"' })
          : json({}, 304),
    });
    const first = await catalog.refresh();
    expect(first.status).toBe('updated');
    expect(catalog.getState().etag).toBe('W/"pricing-v1"');
    const entryCount = Object.keys(catalog.getState().entries).length;

    const second = await catalog.refresh({ force: true });
    expect(second.status).toBe('not_modified');
    expect(second.entries).toBe(entryCount);
    expect(req.calls[1].options.headers['If-None-Match']).toBe('W/"pricing-v1"');
  });
});

// ───────────────────────────── Transport limits & safety ─────────────────────────────

describe('models.dev fetch limits and safety', () => {
  it('passes an 8s timeout and 16MB byte cap with a GET request', async () => {
    const { catalog, req } = newCatalog();
    await catalog.refresh();
    expect(req.calls[0].url).toBe(MODELS_DEV_URL);
    expect(req.calls[0].options.method).toBe('GET');
    expect(req.calls[0].options.timeoutMs).toBe(MODELS_DEV_TIMEOUT_MS);
    expect(req.calls[0].options.maxBytes).toBe(MODELS_DEV_MAX_BYTES);
    expect(MODELS_DEV_TIMEOUT_MS).toBe(8000);
    expect(MODELS_DEV_MAX_BYTES).toBe(16 * 1024 * 1024);
  });

  it('never attaches user credentials or custom headers to the public request', async () => {
    const secret = 'sk-super-secret-1234';
    const { catalog, req } = newCatalog({ secrets: [secret] });
    await catalog.refresh();
    expect(req.calls[0].options.headers).toEqual({ Accept: 'application/json' });
    expect(JSON.stringify(req.calls[0].options.headers)).not.toContain(secret);
    expect(req.calls[0].options.headers.Authorization).toBeUndefined();
    expect(req.calls[0].options.headers['x-api-key']).toBeUndefined();
    expect(req.calls[0].options.headers['x-goog-api-key']).toBeUndefined();
  });

  it('blocks a target whose DNS resolves to a private IP before any request', async () => {
    const privateDns: DnsLookup = async () => [{ address: '10.0.0.5', family: 4 }];
    const { catalog, req } = newCatalog({ dns: privateDns });
    const result = await catalog.refresh();
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('blocked_target');
    expect(req.calls).toHaveLength(0);
  });

  it('refuses redirects without following them', async () => {
    const { catalog, req } = newCatalog({ responder: () => json({}, 302, { location: MODELS_DEV_URL }) });
    const result = await catalog.refresh();
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('redirect_refused');
    expect(req.calls).toHaveLength(1);
  });

  it('fails gracefully, retains old pricing, flags stale and redacts error output', async () => {
    const entryKey = pricingKey('openai', 'gpt-4o');
    const secret = 'sk-super-secret-1234';
    const { catalog } = newCatalog({
      files: { [CACHE_PATH]: cachedFile(T0 - 1_000, { [entryKey]: record() }) },
      responder: () => Promise.reject(new Error(`upstream exploded with ${secret}`)),
      secrets: [secret],
    });
    await catalog.load();
    const before = catalog.getState().entries;
    const result = await catalog.refresh({ force: true });
    expect(result.ok).toBe(false);
    expect(result.stale).toBe(true);
    expect(result.warnings).toContain(PRICING_STALE_WARNING);
    expect(result.error?.message).toContain('***REDACTED***');
    expect(result.error?.message).not.toContain(secret);
    expect(catalog.getState().entries).toEqual(before);
    expect(catalog.resolve({ id: 'gpt-4o', providerHint: 'openai' })?.record.promptUsd).toBe(2);
  });

  it('treats malformed or empty catalogs as non-blocking failures', async () => {
    const malformed = newCatalog({ responder: () => ({ status: 200, headers: {}, body: '<html>' }) });
    expect((await malformed.catalog.refresh()).error?.code).toBe('invalid_json');
    const empty = newCatalog({ responder: () => json({}) });
    expect((await empty.catalog.refresh()).error?.code).toBe('invalid_catalog');
    const httpFailure = newCatalog({ responder: () => json({}, 503) });
    const failed = await httpFailure.catalog.refresh();
    expect(failed.error).toMatchObject({ code: 'http_error', status: 503 });
    expect(failed.warnings).toContain(PRICING_STALE_WARNING);
  });

  it('surfaces a transport byte-cap error as a graceful failure', async () => {
    const { catalog } = newCatalog({
      responder: () => Promise.reject(new Error('Response exceeds 16777216 bytes')),
    });
    const result = await catalog.refresh();
    expect(result.ok).toBe(false);
    expect(result.stale).toBe(true);
    expect(result.error?.message).toContain('16777216 bytes');
  });
});

// ───────────────────────────── Currency helpers ─────────────────────────────

describe('official currency display metadata', () => {
  it('converts models.dev CNY costs into canonical USD/1M while retaining raw values', () => {
    expect(DEFAULT_USD_TO_CNY).toBe(7.2);
    const parsed = parseModelsDevCatalog(
      { deepseek: { models: { 'deepseek-chat': { currency: 'CNY', cost: { input: 7.2, output: 10.8 }, limit: { context: 64000 } } } } },
      T0,
    );
    const entry = parsed[pricingKey('deepseek', 'deepseek-chat')];
    expect(entry.currency).toBe('CNY');
    expect(entry.rawPrompt).toBe(7.2);
    expect(entry.promptUsd).toBeCloseTo(1, 6);
    expect(entry.completionUsd).toBeCloseTo(1.5, 6);
    expect(entry.contextWindow).toBe(64000);

    const fields = toProviderModelPriceFields(entry);
    expect(fields).toMatchObject({
      price_currency: 'CNY',
      price_source: 'models_dev',
      price_raw_in: 7.2,
      is_free: false,
    });
    expect(fields.price_per_1m_in).toBeCloseTo(1, 6);
    expect(fields.price_per_1m_out).toBeCloseTo(1.5, 6);
  });

  it('defaults manual override currency to the provider official currency', async () => {
    const { catalog } = newCatalog();
    const override = await catalog.setManualOverride('deepseek', 'deepseek-chat', {
      rawPrompt: 7.2,
      rawCompletion: 10.8,
    });
    expect(override.currency).toBe('CNY');
    expect(override.promptUsd).toBeCloseTo(1, 6);
    expect(override.source).toBe('manual');
  });

  it('marks zero-cost models as free in HUD fields', () => {
    const fields = toProviderModelPriceFields(record({ promptUsd: 0, completionUsd: 0 }));
    expect(fields.is_free).toBe(true);
  });
});
