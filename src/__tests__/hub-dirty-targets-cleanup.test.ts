/**
 * Batch A / A2b — dirtyTargets cleanup on 0-change failures,
 * API branch 6h model/endpoint quarantine, and ApiAgentError cause preservation.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { HubStateStore } from '../hub/stateStore';
import { QuotaManager } from '../hub/quota';
import { TaskManager } from '../hub/taskManager';
import { PathWriteLock } from '../hub/workspaceLock';
import { ApiAgentError, runApiAgentTask } from '../hub/drivers/apiAgent';
import {
  MODEL_QUARANTINE_COOLDOWN_SEC,
  classifyError,
  isModelUnavailableError,
} from '../hub/fallbackRouter';
import type { ProviderConfig, ProviderModelSpec } from '../hub/types';

vi.setConfig({ testTimeout: 20000, hookTimeout: 20000 });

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

function tmp(prefix = 'a2b-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function makeOkResponse(text = 'api-ok'): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content: text }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 2 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

function hangingUntilAbort(onCall?: () => void): typeof fetch {
  return vi.fn((_url: any, init: any) => {
    onCall?.();
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal as AbortSignal | undefined;
      const abort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      if (signal?.aborted) {
        abort();
        return;
      }
      signal?.addEventListener('abort', abort, { once: true });
    });
  }) as unknown as typeof fetch;
}

function seedSingleApi(fetchImpl: typeof fetch) {
  const dataDir = tmp('a2b-single-');
  const hubDir = path.join(dataDir, 'hub');
  fs.mkdirSync(hubDir, { recursive: true });
  const providers: ProviderConfig[] = [
    {
      id: 'mockapi',
      label: 'Mock API',
      driver: 'api_agent',
      quota_driver: 'rate_limit',
      api_format: 'openai_chat',
      base_url: 'https://api.mock.test/v1',
      api_key_ref: 'env:TEST_MOCK_KEY',
      models: [{ id: 'mock-model', label: 'Mock Model', is_free: true, context_window: 128000 }],
    },
  ];
  fs.writeFileSync(path.join(hubDir, 'providers.json'), JSON.stringify({ version: 1, providers }), 'utf8');
  fs.writeFileSync(
    path.join(hubDir, 'tiers.json'),
    JSON.stringify({
      version: 1,
      tiers: {
        standard: {
          label: 'standard',
          chain: ['mockapi:mock-model'],
          fallback_on: ['rate_limit', 'quota', 'error', 'timeout', 'context'],
        },
      },
    }),
    'utf8',
  );
  const env = { TEST_MOCK_KEY: 'sk-test-key' } as NodeJS.ProcessEnv;
  const store = new HubStateStore({ dataDir, watch: false, cliReady: true, env });
  const quota = new QuotaManager({ store, hubDir });
  const tasks = new TaskManager({
    store,
    quota,
    hubDir,
    cliReady: true,
    fetch: fetchImpl,
    pathLock: new PathWriteLock(),
    resolveDeps: { env },
  });
  return { dataDir, hubDir, store, tasks };
}

function seedTwoProviders(fetchImpl: typeof fetch) {
  const dataDir = tmp('a2b-two-');
  const hubDir = path.join(dataDir, 'hub');
  fs.mkdirSync(hubDir, { recursive: true });
  const makeProvider = (id: string, baseUrl: string, apiKeyRef: string): ProviderConfig => ({
    id,
    label: id,
    driver: 'api_agent',
    quota_driver: 'rate_limit',
    api_format: 'openai_chat',
    base_url: baseUrl,
    api_key_ref: apiKeyRef,
    models: [{ id: 'm1', label: 'Model 1', is_free: true, context_window: 128000 }],
  });
  const providers: ProviderConfig[] = [
    makeProvider('dead', 'https://dead.test/v1', 'env:DEAD_KEY'),
    makeProvider('healthy', 'https://healthy.test/v1', 'env:HEALTHY_KEY'),
  ];
  fs.writeFileSync(path.join(hubDir, 'providers.json'), JSON.stringify({ version: 1, providers }), 'utf8');
  fs.writeFileSync(
    path.join(hubDir, 'tiers.json'),
    JSON.stringify({
      version: 1,
      tiers: {
        standard: {
          label: 'standard',
          chain: ['dead:m1', 'healthy:m1'],
          fallback_on: ['rate_limit', 'quota', 'error', 'timeout', 'context'],
        },
      },
    }),
    'utf8',
  );
  const env = { DEAD_KEY: 'kd', HEALTHY_KEY: 'kh' } as NodeJS.ProcessEnv;
  const store = new HubStateStore({ dataDir, watch: false, cliReady: true, env });
  const quota = new QuotaManager({ store, hubDir });
  const tasks = new TaskManager({
    store,
    quota,
    hubDir,
    cliReady: true,
    fetch: fetchImpl,
    pathLock: new PathWriteLock(),
    resolveDeps: { env },
  });
  return { dataDir, hubDir, store, tasks };
}

const API_PROVIDER: ProviderConfig = {
  id: 'mockapi',
  label: 'Mock API',
  driver: 'api_agent',
  quota_driver: 'rate_limit',
  api_format: 'openai_chat',
  base_url: 'https://api.mock.test/v1',
  api_key_ref: 'env:TEST_MOCK_KEY',
  models: [{ id: 'mock-model', is_free: true, context_window: 128000 }],
};

const API_MODEL: ProviderModelSpec = {
  id: 'mock-model',
  label: 'Mock Model',
  is_free: true,
  context_window: 128000,
};

describe('A2b computeFailureDirtyDetails — 0-change failures do not poison dirtyTargets', () => {
  it('does not lock dirtyTargets when a stalled task changes 0 files', async () => {
    let calls = 0;
    const fetchMock = vi.fn((url: any, init: any) => {
      calls += 1;
      if (calls === 1) {
        return (hangingUntilAbort() as any)(url, init);
      }
      return Promise.resolve(makeOkResponse('second-ok'));
    }) as unknown as typeof fetch;
    const { tasks, dataDir } = seedSingleApi(fetchMock);
    const srcDir = path.join(dataDir, 'src');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'clean.ts'), 'export const clean = true;\n', 'utf8');

    const request = {
      prompt: 'inspect clean.ts',
      tier: 'standard',
      cwd: dataDir,
      allowedPaths: ['src/clean.ts'],
      stallTimeoutMs: 80,
      deadlineMs: 5000,
    };

    let caught: any;
    try {
      await tasks.runDelegate(request);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeDefined();
    expect(caught.code).toBe('STALL_TIMEOUT');
    expect(caught.details.actualChangedPaths).toEqual([]);
    expect(caught.details.actualDiffHash).toBe('');
    expect(caught.details.partialWriteState).toBe('clean');
    expect(caught.details.dirtyPaths).toEqual([]);

    // No dirtyTargets lock: retrying the same allowedPaths must NOT require acknowledgeDirty.
    const second = await tasks.runDelegate(request);
    expect(second.text).toContain('second-ok');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not lock dirtyTargets when no allowed-paths baseline is available and 0 files change', async () => {
    let calls = 0;
    const fetchMock = vi.fn((url: any, init: any) => {
      calls += 1;
      if (calls === 1) {
        return (hangingUntilAbort() as any)(url, init);
      }
      return Promise.resolve(makeOkResponse('baseline-free-ok'));
    }) as unknown as typeof fetch;
    const { tasks } = seedSingleApi(fetchMock);

    const request = {
      prompt: 'no baseline',
      tier: 'standard',
      allowedPaths: ['src/no-cwd.ts'],
      stallTimeoutMs: 80,
      deadlineMs: 5000,
    };

    let caught: any;
    try {
      await tasks.runDelegate(request);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeDefined();
    expect(caught.code).toBe('STALL_TIMEOUT');
    expect(caught.details.actualChangedPaths).toEqual([]);
    expect(caught.details.partialWriteState).toBe('clean');
    expect(caught.details.dirtyPaths).toEqual([]);

    const second = await tasks.runDelegate(request);
    expect(second.text).toContain('baseline-free-ok');
  });

  it('still locks dirtyTargets for the actually changed file after a partial write failure', async () => {
    const dataDir = tmp('a2b-dirty-');
    const srcDir = path.join(dataDir, 'src');
    fs.mkdirSync(srcDir, { recursive: true });
    const fileA = path.join(srcDir, 'a.ts');
    const fileB = path.join(srcDir, 'b.ts');
    fs.writeFileSync(fileA, 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(fileB, 'export const b = 1;\n', 'utf8');

    let calls = 0;
    const fetchMock = vi.fn((url: any, init: any) => {
      calls += 1;
      if (calls === 1) {
        fs.writeFileSync(fileA, 'export const a = 2; // partial\n', 'utf8');
        return (hangingUntilAbort() as any)(url, init);
      }
      return Promise.resolve(makeOkResponse('after-ack-ok'));
    }) as unknown as typeof fetch;
    const { tasks } = seedSingleApi(fetchMock);

    const request = {
      prompt: 'edit a.ts',
      tier: 'standard',
      cwd: dataDir,
      allowedPaths: ['src/a.ts', 'src/b.ts'],
      stallTimeoutMs: 80,
      deadlineMs: 5000,
    };

    let caught: any;
    try {
      await tasks.runDelegate(request);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeDefined();
    expect(caught.code).toBe('STALL_TIMEOUT');
    expect(caught.details.actualChangedPaths).toEqual(['src/a.ts']);
    expect(caught.details.dirtyPaths).toEqual(['src/a.ts']);
    expect(caught.details.partialWriteState).toBe('dirty_modified');
    expect(typeof caught.details.actualDiffHash).toBe('string');
    expect(caught.details.actualDiffHash.length).toBeGreaterThan(0);

    await expect(tasks.runDelegate(request)).rejects.toMatchObject({
      code: 'DIRTY_PATHS_UNVERIFIED',
      status: 409,
      details: {
        dirtyPaths: ['src/a.ts'],
        partialWriteState: 'dirty_unverified',
      },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const acknowledged = await tasks.runDelegate({ ...request, acknowledgeDirty: true });
    expect(acknowledged.text).toContain('after-ack-ok');
    // Success clears dirty state for subsequent runs too.
    const next = await tasks.runDelegate(request);
    expect(next.text).toContain('after-ack-ok');
  });
});

describe('A2b apiAgent error cause preservation', () => {
  it('preserves ECONNREFUSED cause when wrapping fetch failures', async () => {
    const cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:11434'), {
      code: 'ECONNREFUSED',
    });
    const fetchErr = Object.assign(new TypeError('fetch failed'), { cause });
    const fetchMock = vi.fn(async () => {
      throw fetchErr;
    }) as unknown as typeof fetch;

    const err = await runApiAgentTask({
      provider: API_PROVIDER,
      model: API_MODEL,
      apiKey: 'sk-test',
      prompt: 'hi',
      fetch: fetchMock,
    }).catch((error) => error);

    expect(err).toBeInstanceOf(ApiAgentError);
    expect(err.code).toBe('network');
    expect(err.cause).toBe(fetchErr);
    expect(err.cause.cause).toBe(cause);
    expect(isModelUnavailableError(err)).toBe(true);
    expect(classifyError(err)).toEqual({
      kind: '503',
      retryAfterSec: MODEL_QUARANTINE_COOLDOWN_SEC,
    });
  });

  it('preserves AggregateError cause chain with ECONNREFUSED children', async () => {
    const e1 = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:11434'), {
      code: 'ECONNREFUSED',
    });
    const e2 = Object.assign(new Error('connect ECONNREFUSED ::1:11434'), {
      code: 'ECONNREFUSED',
    });
    const aggregate = new AggregateError([e1, e2], 'All promises were rejected');
    const fetchErr = Object.assign(new TypeError('fetch failed'), { cause: aggregate });
    const fetchMock = vi.fn(async () => {
      throw fetchErr;
    }) as unknown as typeof fetch;

    const err = await runApiAgentTask({
      provider: API_PROVIDER,
      model: API_MODEL,
      apiKey: 'sk-test',
      prompt: 'hi',
      fetch: fetchMock,
    }).catch((error) => error);

    expect(err).toBeInstanceOf(ApiAgentError);
    expect(err.code).toBe('network');
    expect(err.cause).toBe(fetchErr);
    expect(err.cause.cause).toBe(aggregate);
    expect(isModelUnavailableError(err)).toBe(true);
    expect(classifyError(err)).toEqual({
      kind: '503',
      retryAfterSec: MODEL_QUARANTINE_COOLDOWN_SEC,
    });
  });

  it('preserves cause on timeout wrap and keeps timeout non-quarantined', async () => {
    const abortErr = Object.assign(new Error('This operation was aborted'), {
      name: 'AbortError',
    });
    const fetchMock = vi.fn((_url: any, init: any) => {
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal as AbortSignal | undefined;
        const abort = () => reject(abortErr);
        if (signal?.aborted) {
          abort();
          return;
        }
        signal?.addEventListener('abort', abort, { once: true });
      });
    }) as unknown as typeof fetch;

    const err = await runApiAgentTask({
      provider: API_PROVIDER,
      model: API_MODEL,
      apiKey: 'sk-test',
      prompt: 'hi',
      timeoutMs: 25,
      fetch: fetchMock,
    }).catch((error) => error);

    expect(err).toBeInstanceOf(ApiAgentError);
    expect(err.code).toBe('timeout');
    expect(err.cause).toBe(abortErr);
    expect(isModelUnavailableError(err)).toBe(false);
    expect(classifyError(err)).toEqual({ kind: 'timeout' });
  });

  it('classifies wrapped HTTP 404 and unsupported-tools 400 as 6h quarantine, generic 400 context as context', async () => {
    const notFound = await runApiAgentTask({
      provider: API_PROVIDER,
      model: API_MODEL,
      apiKey: 'sk-test',
      prompt: 'hi',
      fetch: (async () =>
        new Response(JSON.stringify({ error: { message: 'model not found' } }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        })) as unknown as typeof fetch,
    }).catch((error) => error);

    expect(notFound).toBeInstanceOf(ApiAgentError);
    expect(notFound.status).toBe(404);
    expect(isModelUnavailableError(notFound)).toBe(true);
    expect(classifyError(notFound)).toEqual({
      kind: '503',
      retryAfterSec: MODEL_QUARANTINE_COOLDOWN_SEC,
    });

    const tools400 = await runApiAgentTask({
      provider: API_PROVIDER,
      model: API_MODEL,
      apiKey: 'sk-test',
      prompt: 'hi',
      fetch: (async () =>
        new Response(
          JSON.stringify({ error: { message: 'Function calling is not enabled for models/qwen' } }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        )) as unknown as typeof fetch,
    }).catch((error) => error);

    expect(tools400).toBeInstanceOf(ApiAgentError);
    expect(tools400.status).toBe(400);
    expect(isModelUnavailableError(tools400)).toBe(true);
    expect(classifyError(tools400)).toEqual({
      kind: '503',
      retryAfterSec: MODEL_QUARANTINE_COOLDOWN_SEC,
    });

    const context400 = await runApiAgentTask({
      provider: API_PROVIDER,
      model: API_MODEL,
      apiKey: 'sk-test',
      prompt: 'hi',
      fetch: (async () =>
        new Response(JSON.stringify({ error: { message: 'maximum context length exceeded' } }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        })) as unknown as typeof fetch,
    }).catch((error) => error);

    expect(context400).toBeInstanceOf(ApiAgentError);
    expect(context400.status).toBe(400);
    expect(isModelUnavailableError(context400)).toBe(false);
    expect(classifyError(context400)).toEqual({ kind: 'context' });
  });
});

describe('A2b TaskManager API branch — 6h quarantine and non-mislocking', () => {
  const quarantineCases: Array<[string, () => Promise<Response>]> = [
    [
      'ECONNREFUSED fetch failure',
      async () => {
        throw Object.assign(new TypeError('fetch failed'), {
          cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:11434'), {
            code: 'ECONNREFUSED',
          }),
        });
      },
    ],
    [
      'HTTP 404 retired model',
      async () =>
        new Response(JSON.stringify({ error: { message: 'model not found' } }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        }),
    ],
    [
      'HTTP 400 function calling unsupported',
      async () =>
        new Response(
          JSON.stringify({ error: { message: 'Function calling is not enabled for models/qwen' } }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        ),
    ],
  ];

  it.each(quarantineCases)(
    'cools down %s for 6h (21600s) and falls back to the healthy provider',
    async (_label, makeDeadResponse) => {
      const calledUrls: string[] = [];
      const fetchMock = vi.fn(async (url: any) => {
        const target = String(url);
        calledUrls.push(target);
        if (target.includes('dead.test')) {
          return makeDeadResponse();
        }
        return makeOkResponse('healthy-ok');
      }) as unknown as typeof fetch;
      const { tasks, store } = seedTwoProviders(fetchMock);

      const result = await tasks.runOffload({ prompt: 'say hi', tier: 'standard' });
      expect(result.provider).toBe('healthy');
      expect(result.text).toContain('healthy-ok');
      expect(calledUrls.filter((u) => u.includes('dead.test'))).toHaveLength(1);
      expect(calledUrls.filter((u) => u.includes('healthy.test'))).toHaveLength(1);

      const cooldown = store.getState().cooldowns['dead:m1'];
      expect(cooldown).toBeDefined();
      expect(cooldown.reason).toBe('503');
      expect(cooldown.retryAfterSec).toBe(MODEL_QUARANTINE_COOLDOWN_SEC);
      expect(cooldown.retryAfterSec).toBe(21600);
      // Dead node is cooled down at node level, not provider-wide.
      expect(store.getState().cooldowns['dead:*']).toBeUndefined();
    },
  );

  it('does not apply 6h quarantine to generic 400 context errors', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ error: { message: 'maximum context length exceeded' } }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      }),
    ) as unknown as typeof fetch;
    const { tasks, store } = seedSingleApi(fetchMock);

    await expect(tasks.runOffload({ prompt: 'too long', tier: 'standard' })).rejects.toBeTruthy();
    expect(store.getState().cooldowns['mockapi:mock-model']).toBeUndefined();
  });

  it('does not apply 6h quarantine to timeout-wrapped fetch failures', async () => {
    const fetchMock = vi.fn(async () => {
      throw Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('Connect Timeout Error'), {
          code: 'UND_ERR_CONNECT_TIMEOUT',
        }),
      });
    }) as unknown as typeof fetch;
    const { tasks, store } = seedSingleApi(fetchMock);

    await expect(tasks.runOffload({ prompt: 'slow', tier: 'standard' })).rejects.toBeTruthy();
    const cooldown = store.getState().cooldowns['mockapi:mock-model'];
    expect(cooldown).toBeDefined();
    expect(cooldown.reason).toBe('timeout');
    expect(cooldown.retryAfterSec).not.toBe(MODEL_QUARANTINE_COOLDOWN_SEC);
    expect(cooldown.retryAfterSec).toBeLessThan(1000);
  });
});
