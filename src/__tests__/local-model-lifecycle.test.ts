import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_LOCAL_MODEL_IDLE_CONFIG,
  isLoopbackOrPrivateLocalEndpoint,
  LOCAL_MODEL_IDLE_TIMEOUT_MAX_MS,
  LOCAL_MODEL_IDLE_TIMEOUT_MIN_MS,
  LocalModelLifecycleManager,
  normalizeLocalModelIdleConfig,
} from '../hub/localModelLifecycle';
import { createHubRuntime } from '../hub/index';
import { HubStateStore } from '../hub/stateStore';
import { QuotaManager } from '../hub/quota';
import { TaskManager } from '../hub/taskManager';
import type { ProviderConfig } from '../hub/types';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'agy-req011-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeLocalHub(
  dir: string,
  providers: ProviderConfig[],
  tiers: Record<string, { chain: string[] }> = { heavy_cli: { chain: ['ollama:qwen4'] } },
): string {
  const hubDir = path.join(dir, 'hub');
  fs.mkdirSync(hubDir, { recursive: true });
  fs.writeFileSync(path.join(hubDir, 'providers.json'), JSON.stringify({ version: 1, providers }), 'utf8');
  const normalizedTiers: Record<string, { label: string; chain: string[]; fallback_on: string[] }> = {};
  for (const [key, value] of Object.entries(tiers)) {
    normalizedTiers[key] = {
      label: key,
      chain: value.chain,
      fallback_on: ['rate_limit', 'quota', 'error', 'timeout', 'context'],
    };
  }
  fs.writeFileSync(
    path.join(hubDir, 'tiers.json'),
    JSON.stringify({ version: 1, tiers: normalizedTiers }),
    'utf8',
  );
  return hubDir;
}

const OLLAMA_PROVIDER: ProviderConfig = {
  id: 'ollama',
  label: 'Ollama',
  driver: 'api_agent',
  quota_driver: 'local_ledger',
  api_format: 'openai',
  base_url: 'http://127.0.0.1:11434/v1',
  api_key_ref: 'env:TEST_LOCAL_KEY',
  category: 'local',
  models: [{ id: 'qwen4', context_window: 32768 }],
};

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

function hubFetch(
  port: number,
  token: string,
  method: string,
  pathname: string,
  body?: unknown,
): Promise<{ status: number; json: any; raw: string }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: pathname,
        method,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(payload !== undefined
            ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
            : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json: any = raw;
          try {
            json = JSON.parse(raw);
          } catch {
            /* keep raw */
          }
          resolve({ status: res.statusCode ?? 0, json, raw });
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

afterEach(() => {
  vi.useRealTimers();
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore cleanup errors on Windows */
    }
  }
});

describe('REQ-011 — LocalModelLifecycleManager idle unload', () => {
  it('normalizes defaults, preserves booleans, and clamps timeout to 1m..24h', () => {
    expect(normalizeLocalModelIdleConfig()).toEqual(DEFAULT_LOCAL_MODEL_IDLE_CONFIG);
    expect(DEFAULT_LOCAL_MODEL_IDLE_CONFIG).toEqual({
      enabled: true,
      idleTimeoutMs: 600_000,
      cliEnabled: true,
      cliIdleTimeoutMs: 1_800_000,
      ideEnabled: true,
      ideIdleTimeoutMs: 600_000,
    });
    expect(normalizeLocalModelIdleConfig({ idleTimeoutMs: 1 }).idleTimeoutMs).toBe(
      LOCAL_MODEL_IDLE_TIMEOUT_MIN_MS,
    );
    expect(normalizeLocalModelIdleConfig({ idleTimeoutMs: 999_999_999 }).idleTimeoutMs).toBe(
      LOCAL_MODEL_IDLE_TIMEOUT_MAX_MS,
    );
    expect(normalizeLocalModelIdleConfig({ enabled: false, idleTimeoutMs: 'bad' })).toEqual({
      enabled: false,
      idleTimeoutMs: 600_000,
      cliEnabled: true,
      cliIdleTimeoutMs: 1_800_000,
      ideEnabled: true,
      ideIdleTimeoutMs: 600_000,
    });
    expect(
      normalizeLocalModelIdleConfig({ idleTimeoutMs: 120_000 }, { enabled: false, idleTimeoutMs: 300_000 }),
    ).toEqual({
      enabled: false,
      idleTimeoutMs: 120_000,
      cliEnabled: true,
      cliIdleTimeoutMs: 1_800_000,
      ideEnabled: true,
      ideIdleTimeoutMs: 600_000,
    });
  });

  it('accepts only loopback and RFC1918 private endpoints', () => {
    expect(isLoopbackOrPrivateLocalEndpoint('http://localhost:11434/v1/chat/completions')).toBe(true);
    expect(isLoopbackOrPrivateLocalEndpoint('http://127.0.0.1:11434/v1')).toBe(true);
    expect(isLoopbackOrPrivateLocalEndpoint('http://10.0.0.5:8000/v1')).toBe(true);
    expect(isLoopbackOrPrivateLocalEndpoint('http://172.16.0.1:8080/v1')).toBe(true);
    expect(isLoopbackOrPrivateLocalEndpoint('http://172.31.255.254:8080/v1')).toBe(true);
    expect(isLoopbackOrPrivateLocalEndpoint('http://192.168.1.9:1234/v1')).toBe(true);
    expect(isLoopbackOrPrivateLocalEndpoint('http://[::1]:11434/v1')).toBe(true);
    expect(isLoopbackOrPrivateLocalEndpoint('https://api.openai.com/v1/chat/completions')).toBe(false);
    expect(isLoopbackOrPrivateLocalEndpoint('http://8.8.8.8/v1')).toBe(false);
    expect(isLoopbackOrPrivateLocalEndpoint('http://172.32.0.1/v1')).toBe(false);
    expect(isLoopbackOrPrivateLocalEndpoint('ftp://localhost/v1')).toBe(false);
    expect(isLoopbackOrPrivateLocalEndpoint('not a url')).toBe(false);
    expect(isLoopbackOrPrivateLocalEndpoint(undefined)).toBe(false);
  });

  it('unloads Ollama models with keep_alive:0 after the idle timeout and never sends credentials', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ status: 'ok' }));
    let clock = 1_000_000;
    const onStateChange = vi.fn();
    const manager = new LocalModelLifecycleManager({
      config: { enabled: true, idleTimeoutMs: 60_000 },
      now: () => clock,
      fetch: fetchMock as unknown as typeof fetch,
      onStateChange,
    });

    manager.markStart('req-1', 'ollama', 'qwen4', 'http://localhost:11434/v1/chat/completions');
    manager.markEnd('req-1');
    expect(manager.getStatus().providers[0]?.nextUnloadAt).toBe(clock + 60_000);

    clock += 59_999;
    await expect(manager.checkIdle()).resolves.toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();

    clock += 1;
    const results = await manager.checkIdle();
    expect(results).toEqual([
      {
        providerId: 'ollama',
        modelId: 'qwen4',
        unloaded: true,
        status: 'unloaded',
        reason: 'ollama_keep_alive_0',
      },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('http://localhost:11434/api/generate');
    expect(init?.method).toBe('POST');
    expect(JSON.stringify(init?.headers ?? {})).not.toMatch(/authorization|bearer/i);
    expect(JSON.parse(String(init?.body))).toEqual({ model: 'qwen4', keep_alive: 0, prompt: '' });
    expect(onStateChange).toHaveBeenCalled();
    expect(manager.getStatus().providers[0]).toMatchObject({
      lastUnloadAt: clock,
      lastUnloadReason: 'idle',
      models: [],
    });
    expect(manager.getStatus().providers[0]?.lastUnloadError).toBeUndefined();

    // No repeated unload attempts until a new request arrives.
    clock += 120_000;
    await manager.checkIdle();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // A new request resets the idle timer and allows a second unload later.
    manager.touch('ollama', 'qwen4');
    clock += 60_000;
    const second = await manager.checkIdle();
    expect(second[0]?.status).toBe('unloaded');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not unload while a request is in flight, and new activity resets the timer', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ status: 'ok' }));
    let clock = 500_000;
    const manager = new LocalModelLifecycleManager({
      config: { enabled: true, idleTimeoutMs: 60_000 },
      now: () => clock,
      fetch: fetchMock as unknown as typeof fetch,
    });

    manager.markStart('req-active', 'ollama', 'qwen4', 'http://127.0.0.1:11434/v1/chat/completions');
    clock += 120_000;
    await expect(manager.checkIdle()).resolves.toEqual([]);
    expect(manager.getRemainingMs('ollama')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    manager.markEnd('req-active');
    clock += 30_000;
    manager.touch('ollama', 'qwen4');
    clock += 30_000;
    await expect(manager.checkIdle()).resolves.toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();

    clock += 30_000;
    const results = await manager.checkIdle();
    expect(results[0]?.status).toBe('unloaded');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('respects enabled:false and clamps runtime config updates', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ status: 'ok' }));
    let clock = 10_000;
    const onStateChange = vi.fn();
    const manager = new LocalModelLifecycleManager({
      config: { enabled: false, idleTimeoutMs: 60_000 },
      now: () => clock,
      fetch: fetchMock as unknown as typeof fetch,
      onStateChange,
    });
    manager.touch('ollama', 'qwen4', 'http://localhost:11434/v1/chat/completions');
    clock += 3_600_000;
    await expect(manager.checkIdle()).resolves.toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();

    expect(manager.setConfig({ enabled: true, idleTimeoutMs: 1 }).idleTimeoutMs).toBe(
      LOCAL_MODEL_IDLE_TIMEOUT_MIN_MS,
    );
    expect(onStateChange).toHaveBeenCalledTimes(1);
    await manager.checkIdle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('refuses to contact public endpoints even when the provider id looks local', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ status: 'ok' }));
    let clock = 0;
    const manager = new LocalModelLifecycleManager({
      config: { enabled: true, idleTimeoutMs: 60_000 },
      now: () => clock,
      fetch: fetchMock as unknown as typeof fetch,
    });
    manager.markStart('p1', 'ollama', 'qwen4', 'https://api.example.com/v1/chat/completions');
    manager.markEnd('p1');
    clock += 60_000;
    const results = await manager.checkIdle();
    expect(results).toEqual([
      {
        providerId: 'ollama',
        unloaded: false,
        status: 'skipped',
        reason: 'non_local_endpoint',
      },
    ]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('invokes managed-process stoppers and skips busy manual unloads', async () => {
    let clock = 0;
    const stopper = vi.fn(() => undefined);
    const manager = new LocalModelLifecycleManager({
      config: { enabled: true, idleTimeoutMs: 60_000 },
      now: () => clock,
    });
    const unregister = manager.registerManagedStopper('lmstudio', stopper);
    manager.markStart('lm-1', 'lmstudio', 'qwen4', 'http://localhost:1234/v1/chat/completions');
    expect(await manager.unloadNow('lmstudio')).toEqual([
      { providerId: 'lmstudio', status: 'busy', unloaded: false, reason: 'in_flight' },
    ]);
    expect(stopper).not.toHaveBeenCalled();

    manager.markEnd('lm-1');
    clock += 60_000;
    const results = await manager.checkIdle();
    expect(stopper).toHaveBeenCalledTimes(1);
    expect(results).toEqual([
      {
        providerId: 'lmstudio',
        unloaded: true,
        status: 'unloaded',
        reason: 'managed_process',
      },
    ]);
    expect(manager.getStatus().providers[0]).toMatchObject({
      hasManagedStopper: true,
      lastUnloadReason: 'idle',
    });

    unregister();
    expect(manager.getStatus().providers[0]?.hasManagedStopper).toBe(false);
  });

  it('discovers loaded models via /api/ps for manual unload when no model was recorded', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ models: [{ name: 'qwen4:latest' }] }))
      .mockResolvedValueOnce(jsonResponse({ status: 'ok' }));
    const manager = new LocalModelLifecycleManager({
      fetch: fetchMock as unknown as typeof fetch,
      resolveEndpoint: (providerId) =>
        providerId === 'ollama' ? 'http://localhost:11434/v1/chat/completions' : undefined,
    });
    const results = await manager.unloadNow('ollama');
    expect(results).toEqual([
      {
        providerId: 'ollama',
        modelId: 'qwen4:latest',
        unloaded: true,
        status: 'unloaded',
        reason: 'ollama_keep_alive_0',
      },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [psUrl, psInit] = fetchMock.mock.calls[0]!;
    expect(psUrl).toBe('http://localhost:11434/api/ps');
    expect(psInit?.method).toBe('GET');
    const [genUrl, genInit] = fetchMock.mock.calls[1]!;
    expect(genUrl).toBe('http://localhost:11434/api/generate');
    expect(JSON.parse(String(genInit?.body))).toEqual({
      model: 'qwen4:latest',
      keep_alive: 0,
      prompt: '',
    });
  });

  it('clears its interval timer on stop()', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const fetchMock = vi.fn(async () => jsonResponse({ status: 'ok' }));
    const manager = new LocalModelLifecycleManager({
      config: { enabled: true, idleTimeoutMs: 60_000 },
      checkIntervalMs: 1_000,
      now: () => Date.now(),
      fetch: fetchMock as unknown as typeof fetch,
    });
    manager.markStart('t1', 'ollama', 'qwen4', 'http://localhost:11434/v1/chat/completions');
    manager.markEnd('t1');
    manager.start();
    manager.stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('REQ-011 — persisted config and Hub/TaskManager wiring', () => {
  it('persists and clamps localModelLifecycle config in HubStateStore', () => {
    const dir = makeTempDir();
    const store = new HubStateStore({
      dataDir: dir,
      watch: false,
      cliReady: false,
      env: {} as NodeJS.ProcessEnv,
      loadCustomModels: () => [],
    });
    expect(store.getState().localModelLifecycle).toEqual({
      enabled: true,
      idleTimeoutMs: 600_000,
      cliEnabled: true,
      cliIdleTimeoutMs: 1_800_000,
      ideEnabled: true,
      ideIdleTimeoutMs: 600_000,
    });
    store.setLocalModelLifecycleConfig({ enabled: false, idleTimeoutMs: 1 });
    expect(store.getState().localModelLifecycle).toEqual({
      enabled: false,
      idleTimeoutMs: 60_000,
      cliEnabled: true,
      cliIdleTimeoutMs: 1_800_000,
      ideEnabled: true,
      ideIdleTimeoutMs: 600_000,
    });
    store.dispose();

    const reloaded = new HubStateStore({
      dataDir: dir,
      watch: false,
      cliReady: false,
      env: {} as NodeJS.ProcessEnv,
      loadCustomModels: () => [],
    });
    expect(reloaded.getLocalModelLifecycleConfig()).toEqual({
      enabled: false,
      idleTimeoutMs: 60_000,
      cliEnabled: true,
      cliIdleTimeoutMs: 1_800_000,
      ideEnabled: true,
      ideIdleTimeoutMs: 600_000,
    });
    reloaded.dispose();
  });

  it('touches local lifecycle from Hub proxy activity and exposes public status', async () => {
    const dir = makeTempDir();
    writeLocalHub(dir, [OLLAMA_PROVIDER]);
    let clock = 1_000_000;
    const fetchMock = vi.fn(async () => jsonResponse({ status: 'ok' }));
    const runtime = await createHubRuntime({
      dataDir: dir,
      watch: false,
      cliReady: false,
      env: {} as NodeJS.ProcessEnv,
      loadCustomModels: () => [],
      localModelLifecycle: {
        fetch: fetchMock as unknown as typeof fetch,
        now: () => clock,
        checkIntervalMs: 60_000,
      },
    });
    try {
      runtime.handleProxyActivity({ phase: 'start', id: 'req-1', providerId: 'ollama', modelId: 'qwen4' });
      runtime.handleProxyActivity({ phase: 'end', id: 'req-1', providerId: 'ollama', modelId: 'qwen4' });

      const status = runtime.getPublicSnapshot().localModelsStatus;
      expect(status?.providers).toEqual([
        expect.objectContaining({
          providerId: 'ollama',
          models: ['qwen4'],
          inFlight: 0,
          lastActivityAt: clock,
          nextUnloadAt: clock + 600_000,
        }),
      ]);

      clock += 600_000;
      const lifecycle = runtime.localModelLifecycle;
      expect(lifecycle).toBeDefined();
      const results = await lifecycle!.checkIdle();
      expect(results[0]).toMatchObject({ providerId: 'ollama', status: 'unloaded' });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(runtime.getPublicSnapshot().localModelsStatus?.providers[0]?.lastUnloadReason).toBe('idle');
    } finally {
      await runtime.stop();
    }
  });

  it('emits local-model start/end activity around TaskManager API requests', async () => {
    const dir = makeTempDir();
    const hubDir = writeLocalHub(dir, [OLLAMA_PROVIDER]);
    const env = { TEST_LOCAL_KEY: 'local-dummy' } as NodeJS.ProcessEnv;
    const store = new HubStateStore({ dataDir: dir, watch: false, cliReady: true, env });
    const quota = new QuotaManager({ store, hubDir });
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({
        choices: [{ message: { content: 'local-ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 12, completion_tokens: 8 },
      }),
      text: async () => JSON.stringify({ choices: [{ message: { content: 'local-ok' } }] }),
    })) as unknown as typeof fetch;
    const events: unknown[] = [];
    const tm = new TaskManager({
      store,
      quota,
      hubDir,
      cliReady: true,
      fetch: fetchMock,
      resolveDeps: { env },
      onLocalModelActivity: (event) => events.push(event),
    });

    const result = await tm.runDelegate({ prompt: 'hello local', tier: 'heavy_cli' });
    expect(result.provider).toBe('ollama');
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      phase: 'start',
      providerId: 'ollama',
      modelId: 'qwen4',
      endpoint: 'http://127.0.0.1:11434/v1',
    });
    expect((events[0] as { key: string }).key).toContain('task:');
    expect(events[1]).toMatchObject({
      phase: 'end',
      key: (events[0] as { key: string }).key,
      providerId: 'ollama',
      modelId: 'qwen4',
    });
  });

  it('exposes HTTP config/unload routes with auth, validation and state sync', async () => {
    const dir = makeTempDir();
    writeLocalHub(dir, [OLLAMA_PROVIDER]);
    let clock = 1_000_000;
    const fetchMock = vi.fn(async () => jsonResponse({ status: 'ok' }));
    const runtime = await createHubRuntime({
      dataDir: dir,
      port: 0,
      watch: false,
      cliReady: false,
      env: {} as NodeJS.ProcessEnv,
      loadCustomModels: () => [],
      localModelLifecycle: {
        fetch: fetchMock as unknown as typeof fetch,
        now: () => clock,
        checkIntervalMs: 60_000,
      },
    });
    try {
      const unauth = await hubFetch(runtime.port, '', 'GET', '/_hub/local-model');
      expect(unauth.status).toBe(401);

      const initial = await hubFetch(runtime.port, runtime.token, 'GET', '/_hub/local-model');
      expect(initial.status).toBe(200);
      expect(initial.json).toMatchObject({
        ok: true,
        config: { enabled: true, idleTimeoutMs: 600_000 },
      });

      const invalidEnabled = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/local-model/config', {
        enabled: 'yes',
      });
      expect(invalidEnabled.status).toBe(400);
      expect(invalidEnabled.json.error).toBe('invalid_enabled');

      const invalidTimeout = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/local-model/config', {
        idleTimeoutMinutes: -5,
      });
      expect(invalidTimeout.status).toBe(400);
      expect(invalidTimeout.json.error).toBe('invalid_idle_timeout');

      const updated = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/local-model/config', {
        enabled: true,
        idleTimeoutMinutes: 15,
      });
      expect(updated.status).toBe(200);
      expect(updated.json.ok).toBe(true);
      expect(updated.json.config).toEqual({
        enabled: true,
        idleTimeoutMs: 900_000,
        cliEnabled: true,
        cliIdleTimeoutMs: 1_800_000,
        ideEnabled: true,
        ideIdleTimeoutMs: 600_000,
      });
      expect(runtime.localModelLifecycle?.getConfig()).toEqual({
        enabled: true,
        idleTimeoutMs: 900_000,
        cliEnabled: true,
        cliIdleTimeoutMs: 1_800_000,
        ideEnabled: true,
        ideIdleTimeoutMs: 600_000,
      });
      expect(runtime.store.getLocalModelLifecycleConfig()).toEqual({
        enabled: true,
        idleTimeoutMs: 900_000,
        cliEnabled: true,
        cliIdleTimeoutMs: 1_800_000,
        ideEnabled: true,
        ideIdleTimeoutMs: 600_000,
      });

      runtime.handleProxyActivity({ phase: 'start', id: 'http-1', providerId: 'ollama', modelId: 'qwen4' });
      runtime.handleProxyActivity({ phase: 'end', id: 'http-1', providerId: 'ollama', modelId: 'qwen4' });

      const stateRes = await hubFetch(runtime.port, runtime.token, 'GET', '/_hub/state');
      expect(stateRes.status).toBe(200);
      expect(stateRes.json.state.localModelLifecycle).toEqual({
        enabled: true,
        idleTimeoutMs: 900_000,
        cliEnabled: true,
        cliIdleTimeoutMs: 1_800_000,
        ideEnabled: true,
        ideIdleTimeoutMs: 600_000,
      });
      expect(stateRes.json.localModelsStatus.providers[0]).toMatchObject({
        providerId: 'ollama',
        models: ['qwen4'],
        nextUnloadAt: clock + 900_000,
      });

      const invalidUnload = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/local-model/unload', {
        providerId: '',
      });
      expect(invalidUnload.status).toBe(400);
      expect(invalidUnload.json.error).toBe('invalid_provider_id');

      const unload = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/local-model/unload', {
        providerId: 'ollama',
      });
      expect(unload.status).toBe(200);
      expect(unload.json.ok).toBe(true);
      expect(unload.json.results).toEqual([
        {
          providerId: 'ollama',
          modelId: 'qwen4',
          unloaded: true,
          status: 'unloaded',
          reason: 'ollama_keep_alive_0',
        },
      ]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(unload.json.localModelsStatus.providers[0]).toMatchObject({
        providerId: 'ollama',
        lastUnloadReason: 'manual',
      });
    } finally {
      await runtime.stop();
    }
  });
});
