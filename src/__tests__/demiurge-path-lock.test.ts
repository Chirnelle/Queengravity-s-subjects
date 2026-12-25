/**
 * Demiurge redesign — Ticket 02 path write lock / dedupe / dirty-write guards.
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

function tmp(prefix = 'demiurge-lock-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

describe('PathWriteLock (Ticket 02)', () => {
  it('allows disjoint paths concurrently and releases idempotently', () => {
    const lock = new PathWriteLock({ now: () => 1000 });
    const cwd = tmp();
    const a = lock.tryAcquire(cwd, ['src/a.ts'], { taskId: 'task-a', sessionId: 's1' });
    const b = lock.tryAcquire(cwd, ['src/b.ts'], { taskId: 'task-b', sessionId: 's1' });
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    expect(lock.activeCount()).toBe(2);
    expect(lock.activeCount(cwd)).toBe(2);
    expect(lock.getActiveConflicts(cwd, ['src/c.ts'])).toEqual([]);

    if (a.ok) {
      a.lease.release();
      a.lease.release();
    }
    expect(lock.activeCount()).toBe(1);
    if (b.ok) b.lease.release();
    expect(lock.activeCount()).toBe(0);
  });

  it('fails fast on exact and nested prefix overlaps with holder metadata', () => {
    let now = 1_000;
    const lock = new PathWriteLock({ now: () => now });
    const cwd = tmp();
    const held = lock.tryAcquire(cwd, ['src/lib'], { taskId: 'holder-1', sessionId: 's1' });
    expect(held.ok).toBe(true);
    now = 1_350;

    const exact = lock.tryAcquire(cwd, ['src/lib'], { taskId: 'task-2', sessionId: 's2' });
    expect(exact).toMatchObject({
      ok: false,
      conflictPath: 'src/lib',
      holderTaskId: 'holder-1',
      elapsedMs: 350,
    });

    const nested = lock.tryAcquire(cwd, ['src/lib/a.ts', 'other.ts'], {
      taskId: 'task-3',
      sessionId: 's2',
    });
    expect(nested).toMatchObject({
      ok: false,
      conflictPath: 'src/lib/a.ts',
      holderTaskId: 'holder-1',
    });
    expect(lock.getActiveConflicts(cwd, ['src/lib/nested/x.ts'])).toEqual([
      { path: 'src/lib/nested/x.ts', holderTaskId: 'holder-1' },
    ]);
  });

  it('treats empty paths as the whole cwd and isolates separate cwds', () => {
    const lock = new PathWriteLock({ now: () => 1 });
    const cwdA = tmp('demiurge-lock-a-');
    const cwdB = tmp('demiurge-lock-b-');
    const whole = lock.tryAcquire(cwdA, [], { taskId: 'whole-a' });
    expect(whole.ok).toBe(true);
    if (whole.ok) expect(whole.lease.paths).toEqual(['.']);
    const blocked = lock.tryAcquire(cwdA, ['src/anything.ts'], { taskId: 'blocked' });
    expect(blocked).toMatchObject({ ok: false, holderTaskId: 'whole-a' });
    const otherCwd = lock.tryAcquire(cwdB, ['src/anything.ts'], { taskId: 'other-b' });
    expect(otherCwd.ok).toBe(true);

    if (whole.ok) whole.lease.release();
    if (otherCwd.ok) otherCwd.lease.release();
    expect(lock.activeCount()).toBe(0);
  });
});

function seedTaskManager(fetchImpl: typeof fetch, pathLock?: PathWriteLock): {
  tasks: TaskManager;
  dataDir: string;
  store: HubStateStore;
} {
  const dataDir = tmp('demiurge-tm-');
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
  fs.writeFileSync(
    path.join(hubDir, 'providers.json'),
    JSON.stringify({ version: 1, providers }),
    'utf8',
  );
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
    ...(pathLock ? { pathLock } : {}),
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

function successFetch(text = 'api-ok'): typeof fetch {
  return vi.fn(async () => ({
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => ({
      choices: [{ message: { content: text }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 3, completion_tokens: 2 },
    }),
    text: async () =>
      JSON.stringify({
        choices: [{ message: { content: text }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 3, completion_tokens: 2 },
      }),
  })) as unknown as typeof fetch;
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('TaskManager path lock / duplicate / dirty guards', () => {
  it('fails fast on duplicate or overlapping targets while allowing disjoint paths concurrently', async () => {
    let calls = 0;
    const fetchMock = hangingFetch(() => {
      calls += 1;
    });
    const pathLock = new PathWriteLock();
    const { tasks, dataDir, store } = seedTaskManager(fetchMock, pathLock);
    const base = {
      prompt: 'edit one file',
      tier: 'standard',
      cwd: dataDir,
      stallTimeoutMs: 30_000,
      deadlineMs: 30_000,
    };

    const first = tasks.runDelegate({ ...base, allowedPaths: ['src/a.ts'] });
    await waitFor(() => calls === 1);

    const duplicate = tasks.runDelegate({ ...base, allowedPaths: ['src/a.ts'] });
    await expect(duplicate).rejects.toMatchObject({ code: 'DUPLICATE_INFLIGHT', status: 409 });

    const second = tasks.runDelegate({ ...base, allowedPaths: ['src/b.ts'] });
    await waitFor(() => calls === 2);

    const overlapping = tasks.runDelegate({
      ...base,
      allowedPaths: ['src/a.ts', 'src/c.ts'],
    });
    await expect(overlapping).rejects.toMatchObject({
      code: 'PATH_LOCKED',
      status: 409,
    });
    try {
      await overlapping;
    } catch (error: any) {
      expect(error.details).toMatchObject({
        conflictPath: 'src/a.ts',
        suggestedAction: 'wait_or_disjoint_paths',
      });
      expect(typeof error.details.holderTaskId).toBe('string');
    }
    expect(tasks.getDemiurgeMetrics().rejectedPathLocked).toBeGreaterThanOrEqual(1);

    // Abort both in-flight tasks so path locks and watchdogs are released.
    const state = store.getState();
    for (const task of state.tasks) {
      if (task.status === 'running') tasks.abortTask(task.taskId);
    }
    await Promise.allSettled([first, second]);
    expect(pathLock.activeCount()).toBe(0);
  });

  it('requires acknowledgeDirty after a failed/aborted writer and clears dirty state on success', async () => {
    let calls = 0;
    const fetchMock = vi.fn((_url: any, init: any) => {
      calls += 1;
      if (calls === 1) {
        return new Promise((_resolve, reject) => {
          const signal = init?.signal as AbortSignal | undefined;
          const abort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          if (signal?.aborted) abort();
          else signal?.addEventListener('abort', abort, { once: true });
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => ({
          choices: [{ message: { content: 'api-ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 3, completion_tokens: 2 },
        }),
        text: async () =>
          JSON.stringify({
            choices: [{ message: { content: 'api-ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 3, completion_tokens: 2 },
          }),
      });
    }) as unknown as typeof fetch;
    const { tasks, dataDir, store } = seedTaskManager(fetchMock);
    const base = {
      prompt: 'edit one file',
      tier: 'standard',
      cwd: dataDir,
      stallTimeoutMs: 30_000,
      deadlineMs: 30_000,
      allowedPaths: ['src/a.ts'],
    };

    const first = tasks.runDelegate(base);
    await waitFor(() => calls === 1);
    const runningTask = store
      .getState()
      .tasks.find((task) => task.status === 'running' && task.tool === 'delegate_heavy_subagent');
    expect(runningTask).toBeTruthy();
    tasks.abortTask(runningTask!.taskId);
    await expect(first).rejects.toBeTruthy();

    const blocked = tasks.runDelegate(base);
    await expect(blocked).rejects.toMatchObject({
      code: 'DIRTY_PATHS_UNVERIFIED',
      status: 409,
    });
    try {
      await blocked;
    } catch (error: any) {
      expect(error.details).toMatchObject({
        dirtyPaths: ['src/a.ts'],
        partialWriteState: 'dirty_unverified',
      });
    }

    const acknowledged = await tasks.runDelegate({ ...base, acknowledgeDirty: true });
    expect(acknowledged.text).toContain('api-ok');

    // Success clears dirty state, so the next task may proceed without acknowledgeDirty.
    const next = await tasks.runDelegate(base);
    expect(next.text).toContain('api-ok');
  });
});
