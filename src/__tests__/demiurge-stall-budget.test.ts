/**
 * Demiurge redesign — Ticket 05 stall watchdog, deadline budget and progress reset.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { HubStateStore } from '../hub/stateStore';
import { QuotaManager } from '../hub/quota';
import { TaskManager } from '../hub/taskManager';
import { PathWriteLock } from '../hub/workspaceLock';
import type { ProviderConfig } from '../hub/types';
import type { CliSubagentResult, CliSubagentTaskOptions } from '../hub/drivers/cliSubagent';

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

function tmp(prefix = 'demiurge-stall-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function seedApi(fetchImpl: typeof fetch, pathLock: PathWriteLock) {
  const dataDir = tmp();
  const hubDir = path.join(dataDir, 'hub');
  fs.mkdirSync(hubDir, { recursive: true });
  const providers: ProviderConfig[] = [
    {
      id: 'mockapi',
      label: 'Mock API',
      driver: 'api_agent',
      quota_driver: 'balance_api',
      api_format: 'openai_chat',
      base_url: 'https://api.mock.test/v1',
      api_key_ref: 'env:TEST_MOCK_KEY',
      models: [{ id: 'mock-model', label: 'Mock Model', is_free: true }],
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
  store.setArchitectureMode('demiurge');
  const quota = new QuotaManager({ store, hubDir });
  const tasks = new TaskManager({
    store,
    quota,
    hubDir,
    cliReady: true,
    fetch: fetchImpl,
    pathLock,
    resolveDeps: { env },
  });
  return { tasks, dataDir, store };
}

function hangingFetch(onCall?: () => void): typeof fetch {
  return vi.fn((_url: any, init: any) => {
    onCall?.();
    return new Promise((_resolve, reject) => {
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

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('Demiurge stall/deadline watchdogs (Ticket 05)', () => {
  it('aborts stalled tasks with 504 STALL_TIMEOUT, records metrics/dirty state, releases lock and opens circuit', async () => {
    const pathLock = new PathWriteLock();
    const started: number[] = [];
    const fetchMock = hangingFetch(() => started.push(Date.now()));
    const { tasks, dataDir } = seedApi(fetchMock, pathLock);
    const request = {
      prompt: 'edit one file',
      tier: 'standard',
      cwd: dataDir,
      allowedPaths: ['src/a.ts'],
      stallTimeoutMs: 120,
      deadlineMs: 5000,
    };

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(
        tasks.runDelegate({ ...request, ...(attempt > 0 ? { acknowledgeDirty: true } : {}) }),
      ).rejects.toMatchObject({
        code: 'STALL_TIMEOUT',
        status: 504,
      });
      expect(pathLock.activeCount()).toBe(0);
      if (attempt === 0) {
        const dirtyBlocked = tasks.runDelegate({ ...request });
        await expect(dirtyBlocked).rejects.toMatchObject({
          code: 'DIRTY_PATHS_UNVERIFIED',
          status: 409,
          details: {
            dirtyPaths: ['src/a.ts'],
            partialWriteState: 'dirty_unverified',
          },
        });
      }
    }

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(tasks.getDemiurgeMetrics()).toMatchObject({
      stallAborts: 3,
      circuitOpens: 1,
    });
    expect(tasks.getSessionCircuit('default').open).toBe(true);
    expect(tasks.checkDemiurgeAdmission({ sessionId: 'default', architectureMode: 'demiurge' })).toMatchObject({
      ok: false,
      code: 'SESSION_CIRCUIT_OPEN',
      details: { suggestedAction: 'solo_fallback' },
    });
  });

  it('aborts deadline-exceeded tasks with 504 DEADLINE_EXCEEDED independently of stall timeout', async () => {
    const pathLock = new PathWriteLock();
    const fetchMock = hangingFetch();
    const { tasks, dataDir } = seedApi(fetchMock, pathLock);
    const rejection = tasks.runDelegate({
      prompt: 'edit one file',
      tier: 'standard',
      cwd: dataDir,
      allowedPaths: ['src/a.ts'],
      stallTimeoutMs: 10_000,
      deadlineMs: 120,
    });
    await expect(rejection).rejects.toMatchObject({
      code: 'DEADLINE_EXCEEDED',
      status: 504,
    });
    try {
      await rejection;
    } catch (error: any) {
      expect(error.details).toMatchObject({ deadlineMs: 120, stallTimeoutMs: 10_000 });
    }
    expect(tasks.getDemiurgeMetrics().stallAborts).toBe(0);
    expect(pathLock.activeCount()).toBe(0);
  });

  it('resets the stall timer when CLI onProgress updates arrive', async () => {
    const dataDir = tmp();
    const hubDir = path.join(dataDir, 'hub');
    fs.mkdirSync(hubDir, { recursive: true });
    const provider: ProviderConfig = {
      id: 'workbuddy',
      label: 'WorkBuddy CLI',
      driver: 'cli_subagent',
      quota_driver: 'oauth_credits',
      models: [{ id: 'workbuddy-default', context_window: 200000 }],
    };
    fs.writeFileSync(
      path.join(hubDir, 'providers.json'),
      JSON.stringify({ version: 1, providers: [provider] }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(hubDir, 'tiers.json'),
      JSON.stringify({
        version: 1,
        tiers: {
          workbuddy_cli: {
            label: 'WorkBuddy CLI',
            chain: ['workbuddy:active'],
            fallback_on: ['error'],
            timeout_ms: 45_000,
          },
        },
      }),
      'utf8',
    );
    const store = new HubStateStore({ dataDir, watch: false, cliReady: true, env: {} });
    store.setArchitectureMode('demiurge');
    store.setWorkbuddyConfig({
      enabled: true,
      selectedModel: 'workbuddy-default',
      auth: { state: 'unverified_local', verifiedAt: null },
    } as any);
    const quota = new QuotaManager({ store, hubDir });
    const runCliTask = vi.fn(async (opts: CliSubagentTaskOptions): Promise<CliSubagentResult> => {
      for (let i = 1; i <= 5; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 60));
        opts.onProgress?.({
          sessionId: 'sess-progress',
          totals: { input: i * 10, output: i * 5, cached: 0, reasoning: 0, creditsUsed: 0, costUsd: 0 },
          textPreview: `step-${i}`,
        });
      }
      return {
        text: 'progressed-to-completion',
        sessionId: 'sess-progress',
        model: 'workbuddy-default',
        usage: { input: 50, output: 25, cached: 0, reasoning: 0, creditsUsed: 0, costUsd: 0 },
        durationMs: 300,
        exitCode: 0,
      } as any;
    });
    const tasks = new TaskManager({
      store,
      quota,
      hubDir,
      cliReady: true,
      runCliTask: runCliTask as any,
    });
    const result = await tasks.runDelegate({
      prompt: 'stream progress',
      tier: 'workbuddy_cli',
      stallTimeoutMs: 160,
      deadlineMs: 5000,
    });
    expect(result.text).toContain('progressed-to-completion');
    expect(runCliTask).toHaveBeenCalledTimes(1);
    expect(tasks.getDemiurgeMetrics().stallAborts).toBe(0);
  });
});
