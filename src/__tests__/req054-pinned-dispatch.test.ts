import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { HubStateStore } from '../hub/stateStore';
import { QuotaManager } from '../hub/quota';
import { TaskManager, TaskManagerError } from '../hub/taskManager';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-req054-pin-'));
  tempDirs.push(dir);
  return dir;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeFixture(fetchImpl: typeof fetch) {
  const dataDir = makeTempDir();
  const hubDir = path.join(dataDir, 'hub');
  fs.mkdirSync(hubDir, { recursive: true });
  fs.writeFileSync(
    path.join(hubDir, 'providers.json'),
    JSON.stringify({
      version: 1,
      providers: [
        {
          id: 'groq_free',
          label: 'Groq Free',
          driver: 'api_agent',
          quota_driver: 'rate_limit',
          api_format: 'openai',
          base_url: 'https://api.groq.invalid/v1',
          api_key_ref: 'env:GROQ_KEY',
          models: [{ id: 'groq-test-model', context_window: 100000, is_free: true }],
        },
        {
          id: 'google_gemini',
          label: 'Google Gemini',
          driver: 'api_agent',
          quota_driver: 'rate_limit',
          api_format: 'openai',
          base_url: 'https://api.gemini.invalid/v1',
          api_key_ref: 'env:GEMINI_KEY',
          models: [{ id: 'gemini-test-model', context_window: 100000, is_free: true }],
        },
        {
          id: 'deepseek',
          label: 'DeepSeek',
          driver: 'api_agent',
          quota_driver: 'rate_limit',
          api_format: 'openai',
          base_url: 'https://api.deepseek.invalid/v1',
          api_key_ref: 'env:DEEPSEEK_KEY',
          models: [{ id: 'deepseek-chat', context_window: 100000 }],
        },
        {
          id: 'disabled_free',
          label: 'Disabled Free',
          driver: 'api_agent',
          quota_driver: 'rate_limit',
          api_format: 'openai',
          base_url: 'https://api.disabled.invalid/v1',
          api_key_ref: 'env:DISABLED_KEY',
          models: [{ id: 'disabled-model', context_window: 100000, is_free: true }],
        },
      ],
    }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(hubDir, 'tiers.json'),
    JSON.stringify({
      version: 1,
      tiers: {
        free_first: {
          label: 'Free First',
          chain: ['groq_free:groq-test-model', 'google_gemini:gemini-test-model'],
          fallback_on: ['429', '503', 'timeout', 'quota_exhausted', 'error'],
        },
      },
    }),
    'utf8',
  );
  const env = {
    GROQ_KEY: 'sk-groq-secret-key',
    GEMINI_KEY: 'sk-gemini-secret-key',
    DEEPSEEK_KEY: 'sk-deepseek-secret-key',
    DISABLED_KEY: 'sk-disabled-secret-key',
  } as NodeJS.ProcessEnv;
  const store = new HubStateStore({ dataDir, watch: false, cliReady: true, env });
  store.setProviderDisabled('disabled_free', true);
  const quota = new QuotaManager({ store, hubDir });
  const tasks = new TaskManager({
    store,
    quota,
    cliReady: true,
    fetch: fetchImpl,
    resolveDeps: { env },
  });
  return { store, quota, tasks };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('REQ-054 TaskManager pinned single-provider mode', () => {
  it('pins execution to the requested provider and never fails over internally', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ choices: [{ message: { content: 'pinned ok' } }], usage: { prompt_tokens: 5, completion_tokens: 3 } }),
    );
    const { tasks } = makeFixture(fetchMock as unknown as typeof fetch);

    const result = await tasks.runOffload({
      prompt: 'explain the scheduler briefly',
      pinnedProviderId: 'groq_free',
      disableInternalFailover: true,
    });

    expect(result.provider).toBe('groq_free');
    expect(result.text).toContain('pinned ok');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('api.groq.invalid');
  });

  it('writes exactly one cooldown and surfaces retryAfterSec/errorCode on 429 without trying another provider', async () => {
    const fetchMock = vi.fn(async () =>
      new Response('rate limited', { status: 429, headers: { 'retry-after': '7' } }),
    );
    const { store, tasks } = makeFixture(fetchMock as unknown as typeof fetch);

    const error = await tasks
      .runOffload({
        prompt: 'summarize the test failure',
        pinnedProviderId: 'groq_free',
        disableInternalFailover: true,
      })
      .catch((e) => e as TaskManagerError);

    expect(error).toBeInstanceOf(TaskManagerError);
    expect(error.code).toBe('UPSTREAM_HTTP_429');
    expect(error.status).toBe(429);
    expect(error.details?.retryAfterSec).toBe(7);
    expect(error.details?.retryAfterMs).toBe(7000);
    expect(error.details?.errorCode).toBe('UPSTREAM_HTTP_429');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const cooldowns = Object.entries(store.getState().cooldowns);
    expect(cooldowns).toHaveLength(1);
    expect(cooldowns[0][0]).toContain('groq_free:');
    expect(cooldowns[0][1].reason).toBe('429');
    expect(cooldowns[0][1].retryAfterSec).toBe(7);
    expect(JSON.stringify(error.details)).not.toContain('sk-groq-secret-key');
  });

  it('rejects a DeepSeek pinned target with 422 DEEPSEEK_SUBAGENT_FORBIDDEN before any network call', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({}));
    const { tasks } = makeFixture(fetchMock as unknown as typeof fetch);

    const error = await tasks
      .runOffload({
        prompt: 'do not allow deepseek',
        pinnedProviderId: 'deepseek',
        disableInternalFailover: true,
      })
      .catch((e) => e as TaskManagerError);

    expect(error).toBeInstanceOf(TaskManagerError);
    expect(error.code).toBe('DEEPSEEK_SUBAGENT_FORBIDDEN');
    expect(error.status).toBe(422);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects a disabled pinned provider and never calls upstream', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({}));
    const { tasks } = makeFixture(fetchMock as unknown as typeof fetch);

    const error = await tasks
      .runOffload({
        prompt: 'do not dispatch disabled',
        pinnedProviderId: 'disabled_free',
        disableInternalFailover: true,
      })
      .catch((e) => e as TaskManagerError);

    expect(error).toBeInstanceOf(TaskManagerError);
    expect(error.status).toBe(422);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('propagates AbortSignal to upstream execution and parks the task as aborted', async () => {
    let seenSignal: AbortSignal | undefined;
    const fetchMock = vi.fn((_url: string, init: RequestInit) => {
      seenSignal = init.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        const onAbort = () => {
          const abortErr = new Error('aborted');
          abortErr.name = 'AbortError';
          reject(abortErr);
        };
        if (init.signal?.aborted) onAbort();
        else init.signal?.addEventListener('abort', onAbort, { once: true });
      });
    });
    const { store, tasks } = makeFixture(fetchMock as unknown as typeof fetch);
    const controller = new AbortController();

    const pending = tasks
      .runOffload({
        prompt: 'cancel this pinned task',
        pinnedProviderId: 'groq_free',
        disableInternalFailover: true,
        signal: controller.signal,
      })
      .catch((e) => e as Error);
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    const error = await pending;

    expect(error).toBeInstanceOf(TaskManagerError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(seenSignal?.aborted).toBe(true);
    expect(store.getState().tasks[0]?.status).toBe('aborted');
    expect(Object.keys(store.getState().cooldowns)).toHaveLength(0);
  });
});
