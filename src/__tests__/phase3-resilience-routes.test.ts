/**
 * Phase 3 / Track 3C — resilience status query & one-click circuit-breaker reset.
 *
 * Exercises the two new HTTP routes over a real loopback server:
 *   GET  /_hub/resilience        → circuit breaker + prompt cache + provider stats
 *   POST /_hub/resilience/reset  → reset one node key or the whole breaker
 * and asserts the pre-existing health endpoints stay backward compatible.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';

import { handleHubRequest, type HubRoutesOptions } from '../hub/httpRoutes';
import { HubStateStore } from '../hub/stateStore';
import { QuotaManager } from '../hub/quota';
import { TaskManager } from '../hub/taskManager';
import { sharedNodeCircuitBreaker } from '../hub/state/circuitBreaker';
import { sharedPromptCacheTracker } from '../hub/quota/cacheMetrics';
import type { SubagentTelemetry } from '../hub/telemetry';

const dirs: string[] = [];

function tmp(prefix = 'phase3-resilience-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore cleanup errors */
    }
  }
  // The breaker / tracker are process-wide singletons — keep tests isolated.
  sharedNodeCircuitBreaker.reset();
  sharedPromptCacheTracker.reset();
});

/** Build a minimal but valid HubRoutesOptions backed by a temp hub dir. */
function makeOptions(overrides: Partial<HubRoutesOptions> = {}): HubRoutesOptions {
  const dataDir = tmp();
  const hubDir = path.join(dataDir, 'hub');
  fs.mkdirSync(hubDir, { recursive: true });
  const env: NodeJS.ProcessEnv = {};
  const store = new HubStateStore({ dataDir, watch: false, env });
  const quota = new QuotaManager({ store, hubDir });
  const tasks = new TaskManager({ store, quota, hubDir, resolveDeps: { env } });
  return { store, quota, tasks, token: 'tok', hubDir, env, ...overrides };
}

/** Spin up a loopback server around handleHubRequest and run `fn` against it. */
async function withServer<T>(
  options: HubRoutesOptions,
  fn: (base: string) => Promise<T>,
): Promise<T> {
  const server = http.createServer((req, res) => {
    void handleHubRequest(req, res, options);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as { port: number };
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    server.close();
  }
}

const authHeaders = { authorization: 'Bearer tok' };

interface ResilienceBody {
  ok: boolean;
  circuitBreaker: {
    tracked: number;
    open: number;
    entries: Array<{ key: string; state: string }>;
  };
  promptCache: {
    providers: Array<{ providerId: string; tokensSaved: number }>;
    totals: { requests: number; tokensSaved: number };
  };
  providerStats: Record<string, unknown>;
}

describe('GET /_hub/resilience', () => {
  it('returns the circuit-breaker + prompt-cache snapshots and telemetry provider stats', async () => {
    // Open one node (default threshold is 3 consecutive failures).
    sharedNodeCircuitBreaker.recordFailure('prov:model', 'error');
    sharedNodeCircuitBreaker.recordFailure('prov:model', 'error');
    sharedNodeCircuitBreaker.recordFailure('prov:model', 'error');

    sharedPromptCacheTracker.record({
      providerId: 'prov',
      modelId: 'model',
      inputTokens: 100,
      cachedTokens: 40,
      pricePer1mIn: 2,
    });

    const telemetry = {
      getSnapshot: () => ({ providerStats: { prov: { requests: 7, tokens: 1234 } } }),
    } as unknown as SubagentTelemetry;

    const options = makeOptions({ telemetry });

    await withServer(options, async (base) => {
      const res = await fetch(`${base}/_hub/resilience`, { headers: authHeaders });
      expect(res.status).toBe(200);
      const body = (await res.json()) as ResilienceBody;

      expect(body.ok).toBe(true);
      expect(body.circuitBreaker.tracked).toBe(1);
      expect(body.circuitBreaker.open).toBe(1);
      expect(body.circuitBreaker.entries[0]).toMatchObject({ key: 'prov:model', state: 'OPEN' });

      expect(body.promptCache.totals.requests).toBe(1);
      expect(body.promptCache.totals.tokensSaved).toBe(40);
      expect(body.promptCache.providers.find((p) => p.providerId === 'prov')?.tokensSaved).toBe(40);

      expect(body.providerStats).toEqual({ prov: { requests: 7, tokens: 1234 } });
    });
  });

  it('falls back to an empty providerStats object when telemetry is absent', async () => {
    const options = makeOptions();

    await withServer(options, async (base) => {
      const res = await fetch(`${base}/_hub/resilience`, { headers: authHeaders });
      const body = (await res.json()) as ResilienceBody;
      expect(res.status).toBe(200);
      expect(body.ok).toBe(true);
      expect(body.providerStats).toEqual({});
      expect(body.circuitBreaker.tracked).toBe(0);
      expect(body.promptCache.totals.requests).toBe(0);
    });
  });

  it('requires the bearer token like every other hub route', async () => {
    const options = makeOptions();
    await withServer(options, async (base) => {
      const res = await fetch(`${base}/_hub/resilience`);
      expect(res.status).toBe(401);
    });
  });
});

describe('POST /_hub/resilience/reset', () => {
  async function post(base: string, payload: Record<string, unknown>): Promise<{ status: number; body: any }> {
    const res = await fetch(`${base}/_hub/resilience/reset`, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return { status: res.status, body: await res.json() };
  }

  it('resets every tracked node when no key is supplied', async () => {
    sharedNodeCircuitBreaker.recordFailure('a:m', 'error');
    sharedNodeCircuitBreaker.recordFailure('a:m', 'error');
    sharedNodeCircuitBreaker.recordFailure('a:m', 'error');
    sharedNodeCircuitBreaker.recordFailure('b:m', 'error');
    sharedNodeCircuitBreaker.recordFailure('b:m', 'error');
    sharedNodeCircuitBreaker.recordFailure('b:m', 'error');
    expect(sharedNodeCircuitBreaker.getSnapshot().tracked).toBe(2);

    const options = makeOptions();
    await withServer(options, async (base) => {
      const { status, body } = await post(base, {});
      expect(status).toBe(200);
      expect(body.ok).toBe(true);
      expect(body.resetKey).toBe('all');
      expect(body.circuitBreaker.tracked).toBe(0);
      expect(body.circuitBreaker.open).toBe(0);
    });
  });

  it('resets only the requested node and reports the reset key', async () => {
    sharedNodeCircuitBreaker.recordFailure('a:m', 'error');
    sharedNodeCircuitBreaker.recordFailure('a:m', 'error');
    sharedNodeCircuitBreaker.recordFailure('a:m', 'error');
    sharedNodeCircuitBreaker.recordFailure('b:m', 'error');
    sharedNodeCircuitBreaker.recordFailure('b:m', 'error');
    sharedNodeCircuitBreaker.recordFailure('b:m', 'error');

    const options = makeOptions();
    await withServer(options, async (base) => {
      const { status, body } = await post(base, { key: 'a:m' });
      expect(status).toBe(200);
      expect(body.ok).toBe(true);
      expect(body.resetKey).toBe('a:m');
      expect(body.circuitBreaker.tracked).toBe(1);
      expect(body.circuitBreaker.entries[0].key).toBe('b:m');
      // The reset node reports no state (unknown nodes are CLOSED).
      expect(sharedNodeCircuitBreaker.getState('a:m')).toBe('CLOSED');
    });
  });

  it('accepts the nodeKey alias', async () => {
    sharedNodeCircuitBreaker.recordFailure('x:m', 'error');
    sharedNodeCircuitBreaker.recordFailure('x:m', 'error');
    sharedNodeCircuitBreaker.recordFailure('x:m', 'error');

    const options = makeOptions();
    await withServer(options, async (base) => {
      const { status, body } = await post(base, { nodeKey: 'x:m' });
      expect(status).toBe(200);
      expect(body.resetKey).toBe('x:m');
      expect(body.circuitBreaker.tracked).toBe(0);
    });
  });
});

describe('existing health endpoints remain backward compatible', () => {
  it('serves /_hub/health unchanged', async () => {
    const options = makeOptions();
    await withServer(options, async (base) => {
      const res = await fetch(`${base}/_hub/health`, { headers: authHeaders });
      const body = (await res.json()) as Record<string, unknown>;
      expect(res.status).toBe(200);
      expect(body.ok).toBe(true);
      expect(body.name).toBe('subject-harness');
      expect(body.legacyName).toBe('antigravity-subagent-hub');
    });
  });

  it('serves /_hub/health/report with its circuit-breaker & prompt-cache projection', async () => {
    const options = makeOptions();
    await withServer(options, async (base) => {
      const res = await fetch(`${base}/_hub/health/report`, { headers: authHeaders });
      const body = (await res.json()) as Record<string, unknown>;
      expect(res.status).toBe(200);
      expect(body.ok).toBe(true);
      expect(body.circuitBreaker).toBeDefined();
      expect(body.promptCache).toBeDefined();
    });
  });

  it('serves /_hub/diagnostics/failures unchanged', async () => {
    const options = makeOptions();
    await withServer(options, async (base) => {
      const res = await fetch(`${base}/_hub/diagnostics/failures`, { headers: authHeaders });
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body).toBeTypeOf('object');
    });
  });
});
