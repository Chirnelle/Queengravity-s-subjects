/**
 * Regression tests for Hub routing resilience & Demiurge stall prevention:
 * 1. OpenAI-compatible API requests include explicit max_tokens (prevents OpenRouter 65536 402).
 * 2. Provider-scoped 402 / quota_exhausted cooldown skips remaining models of the same provider
 *    and interleaves across healthy fallback providers within MAX_RELAY_CANDIDATES.
 * 3. Pre-execution upstream failures (402/429) do NOT poison dirtyTargets (no false 409 lock).
 * 4. DemiurgeAdmissionTracker defaults to 90s circuit cooldown with solo_immediate hint.
 * 5. openrouter_free config normalization strips non-free paid models.
 * 6. HTTP /_hub/delegate with packet honors top-level body.engine / body.tier.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';

import { runApiAgentTask } from '../hub/drivers/apiAgent';
import {
  MODEL_QUARANTINE_COOLDOWN_SEC,
  classifyError,
  executeWithFallback,
  isModelUnavailableError,
  isProviderScopedFailure,
  isTransientInFlightBudgetError,
  type Candidate,
} from '../hub/fallbackRouter';
import { loadHubConfigs } from '../hub/config';
import { HubStateStore } from '../hub/stateStore';
import { QuotaManager } from '../hub/quota';
import { DemiurgeAdmissionTracker, TaskManager } from '../hub/taskManager';
import { handleHubRequest } from '../hub/httpRoutes';
import type { ProviderConfig } from '../hub/types';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  vi.restoreAllMocks();
});

function tmp(prefix = 'hub-resilience-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

describe('Hub routing resilience & Demiurge stall fixes', () => {
  it('sets explicit max_tokens=4096 for OpenAI-compatible requests', async () => {
    const capturedBodies: Record<string, unknown>[] = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      capturedBodies.push(JSON.parse(String(init?.body ?? '{}')));
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 2 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    await runApiAgentTask({
      provider: {
        id: 'openrouter_free',
        driver: 'api_agent',
        quota_driver: 'rate_limit',
        api_format: 'openai_chat',
        base_url: 'https://openrouter.ai/api/v1',
        models: [{ id: 'meta-llama/llama-3.3-70b-instruct:free', is_free: true }],
      },
      model: { id: 'meta-llama/llama-3.3-70b-instruct:free', is_free: true },
      apiKey: 'test-key',
      prompt: 'hi',
      fetch: fetchMock,
    });

    expect(capturedBodies).toHaveLength(1);
    expect(capturedBodies[0].max_tokens).toBe(4096);
  });

  it('classifies HTTP 402 and OpenRouter credit/in-flight errors as provider-scoped failures', () => {
    const creditErr = Object.assign(
      new Error('HTTP 402: This request requires more credits, or fewer max_tokens. You requested up to 65536 tokens, but can only afford 8179.'),
      { status: 402 },
    );
    const inflightErr = Object.assign(
      new Error('HTTP 402: {"error":{"metadata":{"reason":"in_flight_budget_exhausted"}}}'),
      { status: 402 },
    );
    expect(isProviderScopedFailure(creditErr, 'quota_exhausted')).toBe(true);
    expect(isTransientInFlightBudgetError(creditErr)).toBe(false);
    expect(isProviderScopedFailure(inflightErr, 'quota_exhausted')).toBe(true);
    expect(isTransientInFlightBudgetError(inflightErr)).toBe(true);
  });

  it('interleaves providers and skips remaining models of a 402 provider on first hit', async () => {
    const dataDir = tmp();
    const hubDir = path.join(dataDir, 'hub');
    fs.mkdirSync(hubDir, { recursive: true });

    const manyModels = Array.from({ length: 15 }, (_, i) => ({
      id: `paid-model-${i}`,
      is_free: true,
      context_window: 128000,
    }));
    const providers: ProviderConfig[] = [
      {
        id: 'broken_provider',
        label: 'Broken Provider',
        driver: 'api_agent',
        quota_driver: 'rate_limit',
        api_format: 'openai_chat',
        base_url: 'https://broken.test/v1',
        api_key_ref: 'env:TEST_BROKEN_KEY',
        models: manyModels,
      },
      {
        id: 'healthy_provider',
        label: 'Healthy Provider',
        driver: 'api_agent',
        quota_driver: 'rate_limit',
        api_format: 'openai_chat',
        base_url: 'https://healthy.test/v1',
        api_key_ref: 'env:TEST_HEALTHY_KEY',
        models: [{ id: 'healthy-model', is_free: true, context_window: 128000 }],
      },
    ];
    fs.writeFileSync(path.join(hubDir, 'providers.json'), JSON.stringify({ version: 1, providers }), 'utf8');
    fs.writeFileSync(
      path.join(hubDir, 'tiers.json'),
      JSON.stringify({
        version: 1,
        tiers: {
          test_interleave: {
            label: 'test_interleave',
            chain: ['broken_provider', 'healthy_provider'],
            fallback_on: ['rate_limit', 'quota', 'error', 'timeout'],
          },
        },
      }),
      'utf8',
    );

    const calledUrls: string[] = [];
    const fetchMock = vi.fn(async (url: string) => {
      calledUrls.push(String(url));
      if (String(url).includes('broken.test')) {
        return new Response(
          JSON.stringify({ error: { message: 'This request requires more credits, can only afford 8179', code: 402 } }),
          { status: 402, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'healthy-ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 3 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const env = { TEST_BROKEN_KEY: 'k1', TEST_HEALTHY_KEY: 'k2' } as NodeJS.ProcessEnv;
    const store = new HubStateStore({ dataDir, watch: false, env });
    const quota = new QuotaManager({ store, hubDir, fetch: fetchMock });
    const tasks = new TaskManager({
      store,
      quota,
      hubDir,
      fetch: fetchMock,
      resolveDeps: { env },
    });

    const result = await tasks.runOffload({
      prompt: 'say hello',
      tier: 'test_interleave',
      cwd: dataDir,
    });

    expect(result.provider).toBe('healthy_provider');
    expect(result.text).toContain('healthy-ok');
    // broken_provider should only be hit ONCE (not 12 times!) before provider-scoped cooldown skips it.
    expect(calledUrls.filter((u) => u.includes('broken.test'))).toHaveLength(1);
    expect(calledUrls.filter((u) => u.includes('healthy.test'))).toHaveLength(1);
    expect(store.getState().cooldowns['broken_provider:*']).toBeDefined();
    expect(store.getState().cooldowns['broken_provider:*'].reason).toBe('quota_exhausted');
  });

  it('does NOT poison dirtyTargets when upstream 402 fails before any file write', async () => {
    const dataDir = tmp();
    const hubDir = path.join(dataDir, 'hub');
    fs.mkdirSync(hubDir, { recursive: true });
    const providers: ProviderConfig[] = [
      {
        id: 'mock_p',
        label: 'Mock P',
        driver: 'api_agent',
        quota_driver: 'rate_limit',
        api_format: 'openai_chat',
        base_url: 'https://mock.test/v1',
        api_key_ref: 'env:TEST_MOCK_KEY',
        models: [{ id: 'm1', is_free: true, context_window: 128000 }],
      },
    ];
    fs.writeFileSync(path.join(hubDir, 'providers.json'), JSON.stringify({ version: 1, providers }), 'utf8');
    fs.writeFileSync(
      path.join(hubDir, 'tiers.json'),
      JSON.stringify({
        version: 1,
        tiers: { standard: { label: 'standard', chain: ['mock_p:m1'], fallback_on: ['rate_limit', 'quota'] } },
      }),
      'utf8',
    );

    let attempt = 0;
    const fetchMock = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) {
        return new Response(
          JSON.stringify({ error: { message: 'This request requires more credits', code: 402 } }),
          { status: 402, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'retry-ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 4, completion_tokens: 2 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const env = { TEST_MOCK_KEY: 'k' } as NodeJS.ProcessEnv;
    const store = new HubStateStore({ dataDir, watch: false, env });
    store.setArchitectureMode('demiurge');
    const quota = new QuotaManager({ store, hubDir, fetch: fetchMock });
    const tasks = new TaskManager({
      store,
      quota,
      hubDir,
      fetch: fetchMock,
      resolveDeps: { env },
    });

    const req = {
      prompt: 'edit a.ts',
      tier: 'standard',
      cwd: dataDir,
      allowedPaths: ['src/a.ts'],
    };

    await expect(tasks.runDelegate(req)).rejects.toBeTruthy();
    // Clear provider cooldown so second attempt hits fetch directly, verifying dirtyTargets was NOT set.
    store.setCooldown('mock_p:*', { until: new Date(0).toISOString(), reason: 'test_clear' });
    store.setCooldown('mock_p:m1', { until: new Date(0).toISOString(), reason: 'test_clear' });

    const second = await tasks.runDelegate(req);
    expect(second.text).toContain('retry-ok');
  });

  it('defaults DemiurgeAdmissionTracker circuit cooldown to 90s with solo_immediate hint', () => {
    let now = 50_000;
    const tracker = new DemiurgeAdmissionTracker({ now: () => now });
    tracker.recordOutcome('s1', false);
    tracker.recordOutcome('s1', false);
    tracker.recordOutcome('s1', false);

    const denied = tracker.check('s1', 'demiurge');
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.code).toBe('SESSION_CIRCUIT_OPEN');
      expect(denied.details.openUntil).toBe(now + 90_000);
      expect(denied.details.suggestedAction).toBe('solo_fallback');
      expect(denied.details.fallbackAction).toBe('solo_immediate');
      expect(String(denied.details.hint)).toContain('do NOT call schedule');
    }
  });

  it('strips non-free paid models from openrouter_free when loading hub configs', () => {
    const dataDir = tmp();
    const hubDir = path.join(dataDir, 'hub');
    fs.mkdirSync(hubDir, { recursive: true });
    fs.writeFileSync(
      path.join(hubDir, 'providers.json'),
      JSON.stringify({
        version: 1,
        providers: [
          {
            id: 'openrouter_free',
            label: 'OpenRouter (Free)',
            driver: 'api_agent',
            quota_driver: 'rate_limit',
            api_format: 'openai_chat',
            base_url: 'https://openrouter.ai/api/v1',
            models: [
              { id: 'anthropic/claude-opus-4.6', price_per_1m_in: 15, price_per_1m_out: 75 },
              { id: 'anthropic/claude-haiku-5.5', price_per_1m_in: 1, price_per_1m_out: 5 },
              { id: 'meta-llama/llama-3.3-70b-instruct:free', is_free: true },
            ],
          },
        ],
      }),
      'utf8',
    );

    const { providers } = loadHubConfigs(hubDir);
    const orFree = providers.providers.find((p) => p.id === 'openrouter_free');
    expect(orFree).toBeDefined();
    expect(orFree!.models.map((m) => m.id)).toEqual(['meta-llama/llama-3.3-70b-instruct:free']);
  });

  it('merges top-level body.engine into packet dispatch on /_hub/delegate', async () => {
    const dataDir = tmp();
    const hubDir = path.join(dataDir, 'hub');
    fs.mkdirSync(hubDir, { recursive: true });
    const providers: ProviderConfig[] = [
      {
        id: 'prov_a',
        label: 'Prov A',
        driver: 'api_agent',
        quota_driver: 'rate_limit',
        api_format: 'openai_chat',
        base_url: 'https://a.test/v1',
        api_key_ref: 'env:KEY_A',
        models: [{ id: 'model-a', is_free: true, context_window: 128000 }],
      },
      {
        id: 'prov_b',
        label: 'Prov B',
        driver: 'api_agent',
        quota_driver: 'rate_limit',
        api_format: 'openai_chat',
        base_url: 'https://b.test/v1',
        api_key_ref: 'env:KEY_B',
        models: [{ id: 'model-b', is_free: true, context_window: 128000 }],
      },
    ];
    fs.writeFileSync(path.join(hubDir, 'providers.json'), JSON.stringify({ version: 1, providers }), 'utf8');
    fs.writeFileSync(
      path.join(hubDir, 'tiers.json'),
      JSON.stringify({ version: 1, tiers: { free_first: { chain: ['prov_a', 'prov_b'] } } }),
      'utf8',
    );

    const fetchMock = vi.fn(async (url: string) => {
      const tag = String(url).includes('b.test') ? 'from-b' : 'from-a';
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: tag }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 2 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const env = { KEY_A: 'ka', KEY_B: 'kb' } as NodeJS.ProcessEnv;
    const store = new HubStateStore({ dataDir, watch: false, env });
    store.setArchitectureMode('demiurge');
    const quota = new QuotaManager({ store, hubDir, fetch: fetchMock });
    const tasks = new TaskManager({
      store,
      quota,
      hubDir,
      fetch: fetchMock,
      resolveDeps: { env },
    });

    const server = http.createServer((req, res) => {
      void handleHubRequest(req, res, {
        store,
        quota,
        tasks,
        token: 'tok',
        hubDir,
        env,
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    try {
      const resp = await fetch(`http://127.0.0.1:${addr.port}/_hub/delegate`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer tok',
        },
        body: JSON.stringify({
          engine: 'prov_b',
          packet: {
            contractVersion: 'req-015-contract-v1',
            packetId: 'pkt-engine-merge-1',
            tool: 'delegate_heavy_subagent',
            title: 'Test engine passthrough',
            objective: 'Verify top-level engine merges into packet',
            writeDomain: 'src',
            allowedPaths: ['src/demo.ts'],
            cwd: dataDir,
            permissionMode: 'acceptEdits',
            acceptanceCriteria: ['routes to prov_b'],
            allowNoChanges: true,
          },
        }),
      });
      const body = (await resp.json()) as { ok: boolean; provider?: string; text?: string };
      expect(resp.status).toBe(200);
      expect(body.ok).toBe(true);
      expect(body.provider).toBe('prov_b');
    } finally {
      server.close();
    }
  });
});

describe('Coding pool fast circuit breaker (A2a)', () => {
  const fastQuarantineCases: Array<[string, unknown]> = [
    [
      'ECONNREFUSED',
      Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8080'), {
        code: 'ECONNREFUSED',
      }),
    ],
    [
      'fetch failed',
      Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8080'), {
          code: 'ECONNREFUSED',
        }),
      }),
    ],
    [
      'HTTP 404',
      Object.assign(new Error('HTTP 404: model not found'), { status: 404 }),
    ],
    [
      'HTTP 400 model unavailable',
      Object.assign(
        new Error('HTTP 400: Function calling is not enabled for models/antigravity-preview-05-2026'),
        { status: 400 },
      ),
    ],
  ];

  it.each(fastQuarantineCases)(
    'recognizes %s as model/endpoint unavailable and returns 503 + 6h quarantine',
    (_label, err) => {
      expect(isModelUnavailableError(err)).toBe(true);
      expect(classifyError(err)).toEqual({
        kind: '503',
        retryAfterSec: MODEL_QUARANTINE_COOLDOWN_SEC,
      });
    },
  );

  it('also recognizes bare fetch-failed network errors and HTTP 400 model/endpoint failures', () => {
    expect(isModelUnavailableError(new TypeError('fetch failed'))).toBe(true);
    expect(
      isModelUnavailableError(Object.assign(new Error('fetch failed'), { code: 'network' })),
    ).toBe(true);
    expect(
      isModelUnavailableError(
        Object.assign(new Error('HTTP 400: tool use is not supported by this model'), {
          status: 400,
        }),
      ),
    ).toBe(true);
    expect(
      isModelUnavailableError(
        Object.assign(new Error('HTTP 400: invalid model: Qwen'), { status: 400 }),
      ),
    ).toBe(true);
  });

  it('does not quarantine generic HTTP 400 requests or timeout-wrapped fetch failures', () => {
    const badRequest = Object.assign(new Error('HTTP 400: context length exceeded'), {
      status: 400,
    });
    expect(isModelUnavailableError(badRequest)).toBe(false);
    expect(classifyError(badRequest).kind).toBe('context');
    expect(isModelUnavailableError({ status: 429, message: 'rate limit exceeded' })).toBe(false);
    const timeoutFetch = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('Connect Timeout Error'), {
        code: 'UND_ERR_CONNECT_TIMEOUT',
      }),
    });
    expect(isModelUnavailableError(timeoutFetch)).toBe(false);
    expect(classifyError(timeoutFetch).kind).toBe('timeout');
  });

  it.each(fastQuarantineCases)(
    'executeWithFallback cools down %s for 6h and falls back to next candidate',
    async (_label, err) => {
      const dead: Candidate = { nodeKey: 'qwen:Qwen' } as Candidate;
      const healthy: Candidate = { nodeKey: 'healthy:model' } as Candidate;
      const onCooldown = vi.fn();
      const onSwitch = vi.fn();

      const res = await executeWithFallback({
        candidates: [dead, healthy],
        fallbackOn: ['429', '503', 'timeout', 'quota_exhausted', 'error'],
        execute: async (cand) => {
          if (cand.nodeKey === dead.nodeKey) throw err;
          return 'healthy-ok';
        },
        onCooldown,
        onSwitch,
      });

      expect(res.candidate.nodeKey).toBe(healthy.nodeKey);
      expect(res.result).toBe('healthy-ok');
      expect(onCooldown).toHaveBeenCalledWith(dead.nodeKey, '503', MODEL_QUARANTINE_COOLDOWN_SEC);
      expect(onSwitch).toHaveBeenCalledWith(dead.nodeKey, healthy, '503');
    },
  );
});

describe('W2-A dirty-write fallback guard', () => {
  function seedTwoApiProviders(prefix: string) {
    const dataDir = tmp(prefix);
    const hubDir = path.join(dataDir, 'hub');
    fs.mkdirSync(hubDir, { recursive: true });
    fs.mkdirSync(path.join(dataDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
    const providers: ProviderConfig[] = [
      {
        id: 'prov_a',
        label: 'Prov A',
        driver: 'api_agent',
        quota_driver: 'rate_limit',
        api_format: 'openai_chat',
        base_url: 'https://a.test/v1',
        api_key_ref: 'env:KEY_A',
        models: [{ id: 'model-a', is_free: true, context_window: 128000 }],
      },
      {
        id: 'prov_b',
        label: 'Prov B',
        driver: 'api_agent',
        quota_driver: 'rate_limit',
        api_format: 'openai_chat',
        base_url: 'https://b.test/v1',
        api_key_ref: 'env:KEY_B',
        models: [{ id: 'model-b', is_free: true, context_window: 128000 }],
      },
    ];
    fs.writeFileSync(path.join(hubDir, 'providers.json'), JSON.stringify({ version: 1, providers }), 'utf8');
    fs.writeFileSync(
      path.join(hubDir, 'tiers.json'),
      JSON.stringify({
        version: 1,
        tiers: {
          dirty_guard: {
            label: 'dirty_guard',
            chain: ['prov_a:model-a', 'prov_b:model-b'],
            fallback_on: ['rate_limit', 'quota', 'error', 'timeout', 'context'],
          },
        },
      }),
      'utf8',
    );
    return { dataDir, hubDir };
  }

  function okResponse(tag: string): Response {
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: tag }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 2 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }

  it('aborts fallback with DIRTY_WRITE_ABORTED and locks dirtyTargets when first candidate modified allowedPaths before MAX_TURNS_EXCEEDED', async () => {
    const { dataDir, hubDir } = seedTwoApiProviders('hub-dirty-guard-');
    const targetFile = path.join(dataDir, 'src', 'a.ts');
    const calledUrls: string[] = [];
    const fetchMock = vi.fn(async (url: string) => {
      calledUrls.push(String(url));
      if (String(url).includes('a.test')) {
        // Simulate a worker that already mutated the allowed path before failing.
        fs.writeFileSync(targetFile, 'export const a = 2; // partial write\n', 'utf8');
        return new Response(
          JSON.stringify({ error: { message: 'MAX_TURNS_EXCEEDED: max turns reached' } }),
          { status: 500, headers: { 'content-type': 'application/json' } },
        );
      }
      return okResponse('should-not-be-called');
    }) as unknown as typeof fetch;

    const env = { KEY_A: 'ka', KEY_B: 'kb' } as NodeJS.ProcessEnv;
    const store = new HubStateStore({ dataDir, watch: false, env });
    store.setArchitectureMode('demiurge');
    const quota = new QuotaManager({ store, hubDir, fetch: fetchMock });
    const tasks = new TaskManager({
      store,
      quota,
      hubDir,
      fetch: fetchMock,
      resolveDeps: { env },
    });

    const req = {
      prompt: 'edit src/a.ts',
      tier: 'dirty_guard',
      cwd: dataDir,
      allowedPaths: ['src/a.ts'],
      session_id: 'dirty-guard-session',
    };

    const error = await tasks.runDelegate(req).then(
      () => undefined,
      (err: unknown) => err as {
        code?: string;
        status?: number;
        details?: Record<string, unknown>;
      },
    );
    expect(error).toBeDefined();
    expect(error?.code).toBe('DIRTY_WRITE_ABORTED');
    expect(error?.status).toBe(409);
    expect(error?.details?.dirtyPaths).toEqual(['src/a.ts']);
    expect(error?.details?.actualChangedPaths).toEqual(['src/a.ts']);
    expect(error?.details?.partialWriteState).toBe('dirty_modified');
    expect(error?.details?.failed_candidate).toBe('prov_a:model-a');
    expect(typeof error?.details?.actualDiffHash).toBe('string');
    // The second provider candidate MUST NOT be invoked after a dirty write.
    expect(calledUrls.filter((u) => u.includes('b.test'))).toHaveLength(0);
    expect(calledUrls.filter((u) => u.includes('a.test'))).toHaveLength(1);

    const dirtyTargets = (
      tasks as unknown as { dirtyTargets: Map<string, { taskId: string; dirtyPaths: string[] }> }
    ).dirtyTargets;
    expect(dirtyTargets.size).toBe(1);
    const [locked] = [...dirtyTargets.values()];
    expect(locked.dirtyPaths).toEqual(['src/a.ts']);

    // Locked dirtyTargets blocks the next request on the same session/paths.
    await expect(tasks.runDelegate(req)).rejects.toMatchObject({
      code: 'DIRTY_PATHS_UNVERIFIED',
      status: 409,
    });
  });

  it('falls back to the second candidate when the first candidate fails with zero file changes', async () => {
    const { dataDir, hubDir } = seedTwoApiProviders('hub-clean-fallback-');
    const targetFile = path.join(dataDir, 'src', 'a.ts');
    const before = fs.readFileSync(targetFile, 'utf8');
    const calledUrls: string[] = [];
    const fetchMock = vi.fn(async (url: string) => {
      calledUrls.push(String(url));
      if (String(url).includes('a.test')) {
        return new Response(
          JSON.stringify({ error: { message: 'upstream exploded before any tool call' } }),
          { status: 500, headers: { 'content-type': 'application/json' } },
        );
      }
      return okResponse('fallback-ok');
    }) as unknown as typeof fetch;

    const env = { KEY_A: 'ka', KEY_B: 'kb' } as NodeJS.ProcessEnv;
    const store = new HubStateStore({ dataDir, watch: false, env });
    store.setArchitectureMode('demiurge');
    const quota = new QuotaManager({ store, hubDir, fetch: fetchMock });
    const tasks = new TaskManager({
      store,
      quota,
      hubDir,
      fetch: fetchMock,
      resolveDeps: { env },
    });

    const result = await tasks.runDelegate({
      prompt: 'edit src/a.ts',
      tier: 'dirty_guard',
      cwd: dataDir,
      allowedPaths: ['src/a.ts'],
      session_id: 'clean-fallback-session',
    });

    expect(result.provider).toBe('prov_b');
    expect(result.text).toContain('fallback-ok');
    expect(calledUrls.filter((u) => u.includes('a.test'))).toHaveLength(1);
    expect(calledUrls.filter((u) => u.includes('b.test'))).toHaveLength(1);
    expect(fs.readFileSync(targetFile, 'utf8')).toBe(before);
    const dirtyTargets = (tasks as unknown as { dirtyTargets: Map<string, unknown> }).dirtyTargets;
    expect(dirtyTargets.size).toBe(0);
  });
});
