import { afterEach, describe, expect, it, vi } from 'vitest';
import { Readable } from 'node:stream';
import {
  ALLOWED_FILE_ANALYSIS_PROVIDERS,
  FileAnalysisRoutingError,
  HARD_EXCLUDED_PROVIDER_IDS,
  enforceNoNativeGuard,
  fanOutAndReduce,
  parseWorkerJsonForAnalysis,
  selectCheapAnalysisWorkers,
  type FileAnalysisRequest,
} from '../hub/fileAnalysisRouter';
import { handleHubRequest } from '../hub/httpRoutes';

function visible(ids: string[]) {
  return ids.map((id) => ({ id, configured: true, driver: 'api_agent' }));
}

function okResult(extra: Record<string, unknown> = {}) {
  return {
    text: '{"answers":[]}',
    model: 'cheap-model',
    tokens: { input: 10, output: 5 },
    ...extra,
  };
}

describe('R47 fileAnalysisRouter provider allowlist', () => {
  it('allowlists free/cheap providers in priority order', () => {
    expect(ALLOWED_FILE_ANALYSIS_PROVIDERS.length).toBe(15);
    expect(ALLOWED_FILE_ANALYSIS_PROVIDERS[0].id).toBe('groq_free');
    expect(ALLOWED_FILE_ANALYSIS_PROVIDERS[14].id).toBe('workbuddy-intl');
    for (const spec of ALLOWED_FILE_ANALYSIS_PROVIDERS) {
      expect(['free', 'cheap']).toContain(spec.tier);
    }
  });

  it('rejects native, high-cost and unknown providers', () => {
    for (const id of ['antigravity', 'native-model', 'google_gemini', 'google_ai_studio', 'zai_anthropic', 'opencode', 'trae-global', 'qoder-global', 'unknown_provider', '']) {
      expect(() => enforceNoNativeGuard(id)).toThrow(FileAnalysisRoutingError);
    }
    for (const id of HARD_EXCLUDED_PROVIDER_IDS) {
      expect(() => enforceNoNativeGuard(id)).toThrow(/forbidden|not allowlisted/);
    }
    expect(enforceNoNativeGuard('  GROQ_FREE  ')).toBe('groq_free');
    expect(enforceNoNativeGuard('deepseek')).toBe('deepseek');
  });

  it('selects configured visible providers preserving allowlist priority and tier filter', () => {
    const workers = selectCheapAnalysisWorkers({
      store: { getVisibleProviders: () => visible(['opencode', 'deepseek', 'groq_free', 'workbuddy-cn']) },
    });
    expect(workers).toEqual(['groq_free', 'deepseek', 'workbuddy-cn']);

    const freeOnly = selectCheapAnalysisWorkers({
      store: { getVisibleProviders: () => visible(['deepseek', 'cloudflare_workers_ai', 'groq_free']) },
      preferredTiers: ['free'],
      limit: 1,
    });
    expect(freeOnly).toEqual(['groq_free']);
  });

  it('returns empty list when visible providers contain no allowlisted configured entry', () => {
    expect(
      selectCheapAnalysisWorkers({
        store: { getVisibleProviders: () => [{ id: 'google_gemini', configured: true, driver: 'api_agent' }] },
      }),
    ).toEqual([]);
    expect(
      selectCheapAnalysisWorkers({
        store: { getVisibleProviders: () => [{ id: 'groq_free', configured: false, driver: 'api_agent' }] },
      }),
    ).toEqual([]);
    expect(selectCheapAnalysisWorkers({})).toHaveLength(15);
  });
});

describe('R47 fileAnalysisRouter parsing and validation', () => {
  it('parses fenced JSON objects and rejects invalid payloads', () => {
    expect(parseWorkerJsonForAnalysis('```json\n{"answers":[]}\n```')).toEqual({ answers: [] });
    expect(parseWorkerJsonForAnalysis('prefix {"a":1} suffix')).toEqual({ a: 1 });
    expect(parseWorkerJsonForAnalysis('{"answers":[]')).toBeNull();
    expect(parseWorkerJsonForAnalysis('[1,2,3]')).toBeNull();
    expect(parseWorkerJsonForAnalysis('not json')).toBeNull();
  });

  it('validates request shape', async () => {
    const tasks = { runOffload: vi.fn(async () => okResult()) };
    const base: FileAnalysisRequest = { analysis_id: 'fa_1', chunks: [{ chunk_id: 'c1', prompt: 'question' }] };
    await expect(fanOutAndReduce({ ...base, analysis_id: '' }, { tasks })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(fanOutAndReduce({ ...base, chunks: [] }, { tasks })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(
      fanOutAndReduce(
        {
          ...base,
          chunks: Array.from({ length: 21 }, (_, i) => ({ chunk_id: `c${i}`, prompt: 'x' })),
        },
        { tasks },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(
      fanOutAndReduce(
        {
          ...base,
          chunks: [
            { chunk_id: 'c1', prompt: 'a' },
            { chunk_id: 'c1', prompt: 'b' },
          ],
        },
        { tasks },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(
      fanOutAndReduce({ ...base, chunks: [{ chunk_id: 'c1', prompt: '   ' }] }, { tasks }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(
      fanOutAndReduce({ ...base, chunks: [{ chunk_id: 'c1', prompt: 'x'.repeat(100_001) }] }, { tasks }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(tasks.runOffload).not.toHaveBeenCalled();
  });
});

describe('R47 fileAnalysisRouter fanout', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('pins allowlisted free/cheap providers, disables failover and clamps concurrency to 3', async () => {
    const pending: Array<() => void> = [];
    let active = 0;
    let maxActive = 0;
    const calls: Array<Record<string, unknown>> = [];
    const runOffload = vi.fn((req: Record<string, unknown>) => {
      calls.push(req);
      active += 1;
      maxActive = Math.max(maxActive, active);
      return new Promise<Record<string, unknown>>((resolve) => {
        pending.push(() => {
          active -= 1;
          resolve(okResult());
        });
      });
    });
    const store = {
      getVisibleProviders: () => visible(['groq_free', 'cloudflare_workers_ai', 'deepseek', 'qwen']),
    };
    const chunks = Array.from({ length: 6 }, (_, i) => ({ chunk_id: `c${i}`, prompt: `question ${i}` }));
    const done = fanOutAndReduce(
      {
        analysis_id: 'fa_fanout',
        chunks,
        max_parallel: 99,
        timeout_ms: 60000,
        routing_session_id: 'advisor_sess_1',
      },
      { tasks: { runOffload }, store },
    );
    for (let i = 0; i < 12; i += 1) await Promise.resolve();
    expect(runOffload).toHaveBeenCalledTimes(3);
    expect(maxActive).toBe(3);
    while (pending.length > 0) {
      for (const resolve of pending.splice(0)) resolve();
      for (let i = 0; i < 12; i += 1) await Promise.resolve();
    }
    const res = await done;
    expect(res.ok).toBe(true);
    expect(res.schema_version).toBe(1);
    expect(res.status).toBe('completed');
    expect(res.results).toHaveLength(6);
    expect(res.results.map((r) => r.chunk_id)).toEqual(chunks.map((c) => c.chunk_id));
    expect(maxActive).toBeLessThanOrEqual(3);
    expect(res.provider_calls).toBe(6);
    const allowedIds = ALLOWED_FILE_ANALYSIS_PROVIDERS.map((p) => p.id);
    for (const call of calls) {
      expect(allowedIds).toContain(call.pinnedProviderId);
      expect(call.disableInternalFailover).toBe(true);
      expect(call.routing_session_id).toBe('advisor_sess_1');
      expect(call.cwd).toBeUndefined();
      expect(call.files).toBeUndefined();
      expect(call.allowedPaths).toBeUndefined();
      expect(call.tier).toBeUndefined();
      expect(call.engine).toBeUndefined();
      expect(call.model).toBeUndefined();
      expect(call.provider).toBeUndefined();
    }
    expect(calls.slice(0, 3).map((c) => c.pinnedProviderId)).toEqual([
      'groq_free',
      'cloudflare_workers_ai',
      'deepseek',
    ]);
    expect(res.results[0]).toMatchObject({
      ok: true,
      provider_id: 'groq_free',
      spent: 'free',
      billing_domain: 'external_free',
    });
    expect(res.results[2]).toMatchObject({
      ok: true,
      provider_id: 'deepseek',
      spent: 'cheap',
      billing_domain: 'external_cheap',
    });
  });

  it('retries once on a distinct provider after 429 or invalid JSON', async () => {
    const runOffload = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('rate limited'), { code: 'RATE_LIMITED', status: 429 }))
      .mockResolvedValueOnce(okResult({ text: '```json\n{"answers":[]}\n```' }));
    const res = await fanOutAndReduce(
      { analysis_id: 'fa_retry', chunks: [{ chunk_id: 'c1', prompt: 'q' }] },
      {
        tasks: { runOffload },
        store: { getVisibleProviders: () => visible(['groq_free', 'deepseek']) },
      },
    );
    expect(runOffload).toHaveBeenCalledTimes(2);
    expect(runOffload.mock.calls[0][0].pinnedProviderId).toBe('groq_free');
    expect(runOffload.mock.calls[1][0].pinnedProviderId).toBe('deepseek');
    expect(res.ok).toBe(true);
    expect(res.status).toBe('completed');
    expect(res.provider_calls).toBe(2);
    expect(res.results[0]).toMatchObject({
      ok: true,
      provider_id: 'deepseek',
      attempts: 2,
      spent: 'cheap',
      billing_domain: 'external_cheap',
    });
    expect(res.results[0].text).toContain('"answers"');
  });

  it('retries invalid JSON on a second provider', async () => {
    const runOffload = vi
      .fn()
      .mockResolvedValueOnce({ text: 'not-json', model: 'm1' })
      .mockResolvedValueOnce({ text: '{"answers":[]}', model: 'm2' });
    const res = await fanOutAndReduce(
      { analysis_id: 'fa_invalid', chunks: [{ chunk_id: 'c1', prompt: 'q' }] },
      {
        tasks: { runOffload },
        store: { getVisibleProviders: () => visible(['groq_free', 'deepseek']) },
      },
    );
    expect(runOffload).toHaveBeenCalledTimes(2);
    expect(res.ok).toBe(true);
    expect(res.results[0]).toMatchObject({ ok: true, provider_id: 'deepseek', attempts: 2 });
  });

  it('does not retry when only one provider is eligible', async () => {
    const runOffload = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('server error'), { code: 'PROVIDER_500', status: 500 }));
    const res = await fanOutAndReduce(
      { analysis_id: 'fa_single', chunks: [{ chunk_id: 'c1', prompt: 'q' }] },
      {
        tasks: { runOffload },
        store: { getVisibleProviders: () => visible(['groq_free']) },
      },
    );
    expect(runOffload).toHaveBeenCalledTimes(1);
    expect(res.ok).toBe(false);
    expect(res.status).toBe('offload_pool_unavailable');
    expect(res.error_code).toBe('OFFLOAD_POOL_UNAVAILABLE');
    expect(res.results[0]).toMatchObject({
      chunk_id: 'c1',
      ok: false,
      provider_id: 'groq_free',
      attempts: 1,
      error_code: 'PROVIDER_500',
    });
  });

  it('reports offload_pool_unavailable when all attempts fail', async () => {
    const runOffload = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('server error'), { code: 'PROVIDER_500', status: 500 }));
    const res = await fanOutAndReduce(
      {
        analysis_id: 'fa_fail',
        chunks: [
          { chunk_id: 'c1', prompt: 'q1' },
          { chunk_id: 'c2', prompt: 'q2' },
        ],
      },
      {
        tasks: { runOffload },
        store: { getVisibleProviders: () => visible(['groq_free', 'deepseek']) },
      },
    );
    expect(res.ok).toBe(false);
    expect(res.status).toBe('offload_pool_unavailable');
    expect(res.error_code).toBe('OFFLOAD_POOL_UNAVAILABLE');
    expect(res.provider_calls).toBe(4);
    expect(res.results.every((r) => !r.ok && r.attempts === 2)).toBe(true);
  });

  it('reports NO_ELIGIBLE_WORKERS when no allowlisted provider is configured', async () => {
    const runOffload = vi.fn();
    const res = await fanOutAndReduce(
      { analysis_id: 'fa_none', chunks: [{ chunk_id: 'c1', prompt: 'q' }] },
      {
        tasks: { runOffload },
        store: { getVisibleProviders: () => [{ id: 'google_gemini', configured: true, driver: 'api_agent' }] },
      },
    );
    expect(runOffload).not.toHaveBeenCalled();
    expect(res.ok).toBe(false);
    expect(res.status).toBe('offload_pool_unavailable');
    expect(res.provider_calls).toBe(0);
    expect(res.results[0]).toMatchObject({ ok: false, error_code: 'NO_ELIGIBLE_WORKERS' });
  });

  it('handles per-chunk timeouts without hanging', async () => {
    vi.useFakeTimers();
    const runOffload = vi.fn(() => new Promise<Record<string, unknown>>(() => {}));
    const promise = fanOutAndReduce(
      {
        analysis_id: 'fa_timeout',
        chunks: [{ chunk_id: 'c1', prompt: 'q', timeout_ms: 3000 }],
        timeout_ms: 3000,
      },
      {
        tasks: { runOffload },
        store: { getVisibleProviders: () => visible(['groq_free']) },
      },
    );
    await vi.advanceTimersByTimeAsync(3200);
    const res = await promise;
    expect(res.ok).toBe(false);
    expect(res.status).toBe('offload_pool_unavailable');
    expect(res.results[0].error_code).toBe('CHUNK_TIMEOUT');
  });
});

async function callFileAnalysisRoute(
  body: unknown,
  options: { env?: NodeJS.ProcessEnv; runOffload?: (req: Record<string, unknown>) => Promise<Record<string, unknown>> } = {},
) {
  const payload = JSON.stringify(body);
  const req: any = Readable.from([Buffer.from(payload)]);
  req.method = 'POST';
  req.url = '/_hub/file-analysis';
  req.headers = { authorization: 'Bearer test-token', 'content-type': 'application/json' };
  let status = 0;
  let text = '';
  const res: any = {
    writableEnded: false,
    destroyed: false,
    writeHead(code: number) {
      status = code;
      return this;
    },
    end(chunk?: unknown) {
      if (chunk !== undefined) text += String(chunk);
      this.writableEnded = true;
    },
    on() {
      return this;
    },
    once() {
      return this;
    },
  };
  const runOffload = vi.fn(options.runOffload ?? (async () => okResult()));
  const handled = handleHubRequest(req, res, {
    store: {
      getEffectiveState: () => ({ architecture: { mode: 'demiurge' } }),
      getVisibleProviders: () => visible(['groq_free', 'deepseek']),
    } as any,
    tasks: { runOffload } as any,
    quota: {} as any,
    token: 'test-token',
    instance: 'test',
    env: options.env ?? {},
  });
  const started = Date.now();
  while (!res.writableEnded && Date.now() - started < 3000) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  return { handled, status, json: text ? JSON.parse(text) : undefined, runOffload };
}

describe('R47 /_hub/file-analysis HTTP route', () => {
  it('routes file analysis without truncating worker JSON and returns schema result', async () => {
    const longText = JSON.stringify({ answers: [{ question_id: 'Q1', conclusion: 'x'.repeat(3000) }] });
    const { status, json, runOffload } = await callFileAnalysisRoute(
      {
        schema_version: 1,
        analysis_id: 'fa_route',
        chunks: [{ chunk_id: 'fa_route-c00', prompt: 'analyze', require_json: true }],
        max_parallel: 2,
        provider: 'google_gemini',
        model: 'high-cost',
      },
      { runOffload: async () => ({ text: longText, model: 'cheap', tokens: { input: 3, output: 4 } }) },
    );
    expect(status).toBe(200);
    expect(json).toMatchObject({ ok: true, schema_version: 1, status: 'completed' });
    expect(runOffload).toHaveBeenCalledTimes(1);
    const req = runOffload.mock.calls[0][0];
    expect(req.pinnedProviderId).toBe('groq_free');
    expect(req.disableInternalFailover).toBe(true);
    expect(json.results[0].text).toBe(longText);
  });

  it('rejects Solo mode with 409 and validates invalid requests with 400', async () => {
    const solo = await callFileAnalysisRoute(
      { analysis_id: 'fa_solo', chunks: [{ chunk_id: 'c1', prompt: 'q' }] },
      { env: { AGY_SOLO: '1' } },
    );
    expect(solo.status).toBe(409);
    expect(solo.json.code).toBe('SOLO_MODE_ACTIVE');

    const invalid = await callFileAnalysisRoute({ analysis_id: '', chunks: [] });
    expect(invalid.status).toBe(400);
    expect(invalid.json.code).toBe('INVALID_REQUEST');
  });
});
