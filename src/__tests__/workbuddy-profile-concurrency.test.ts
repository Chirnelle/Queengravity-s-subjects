import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHubRuntime, type HubRuntime } from '../hub/index';
import { TaskManager, TaskManagerError } from '../hub/taskManager';
import { CliSubagentError } from '../hub/drivers/cliSubagent';
import {
  WorkbuddyProfileLock,
  workbuddyProfileLockKey,
  type WorkbuddyProfileBusyResult,
  type WorkbuddyProfileLease,
} from '../hub/workspaceLock';
import type { ProviderConfig, TiersConfigFile } from '../hub/types';

vi.setConfig({ testTimeout: 20000, hookTimeout: 20000 });

const CN = 'workbuddy-cn';
const INTL = 'workbuddy-intl';
const tempDirs: string[] = [];
const runtimes: HubRuntime[] = [];

function makeTempDir(prefix = 'agy-wb-conc-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const rt of runtimes.splice(0)) {
    try {
      await rt.stop();
    } catch {
      /* ignore */
    }
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  vi.restoreAllMocks();
});

function wbProvider(sourceId: 'workbuddy-cn' | 'workbuddy-intl'): ProviderConfig {
  return {
    id: sourceId,
    label: sourceId === INTL ? 'WorkBuddy INTL' : 'WorkBuddy CN',
    driver: 'cli_subagent',
    quota_driver: 'oauth_credits',
    cli_command: 'workbuddy',
    workbuddySource: sourceId === INTL ? 'intl' : 'cn',
    resetTimezone: sourceId === INTL ? 'UTC' : 'Asia/Shanghai',
    models: [
      { id: 'workbuddy-default', context_window: 200000 },
      { id: 'Fast', context_window: 128000 },
    ],
  };
}

function seedConfigs(dataDir: string): void {
  const hubDir = path.join(dataDir, 'hub');
  fs.mkdirSync(hubDir, { recursive: true });
  const fallback_on = ['rate_limit', 'quota', 'error', 'timeout', 'context'];
  const tiers: TiersConfigFile['tiers'] = {
    free_first: { label: 'Free First', chain: [`${CN}:free`, `${INTL}:free`], fallback_on },
    free_then_cheap: {
      label: 'Free Then Cheap',
      chain: [`${CN}:lowcost`, `${INTL}:lowcost`],
      fallback_on,
    },
    cheap_workhorse: {
      label: 'Cheap Workhorse',
      chain: [`${CN}:lowcost`, `${INTL}:lowcost`],
      fallback_on,
    },
    workbuddy_cli: { label: 'Legacy WorkBuddy', chain: ['workbuddy:active'], fallback_on: ['error'] },
  };
  fs.writeFileSync(
    path.join(hubDir, 'providers.json'),
    JSON.stringify({ version: 1, providers: [wbProvider(CN), wbProvider(INTL)] }, null, 2),
    'utf8',
  );
  fs.writeFileSync(path.join(hubDir, 'tiers.json'), JSON.stringify({ version: 1, tiers }, null, 2), 'utf8');
}

async function setupTaskManager(
  profileLock: WorkbuddyProfileLock,
  runCliTask: (opts: any) => Promise<any>,
): Promise<{ rt: HubRuntime; tasks: TaskManager }> {
  const dataDir = makeTempDir();
  seedConfigs(dataDir);
  const rt = await createHubRuntime({ dataDir, cliReady: true, watch: false, env: {} });
  runtimes.push(rt);
  rt.store.setWorkbuddyConfig({ enabled: true, loggedIn: true }, CN);
  rt.store.setWorkbuddyConfig({ enabled: true, loggedIn: true }, INTL);
  const tasks = new TaskManager({
    store: rt.store,
    quota: rt.quota,
    workbuddyModels: rt.workbuddyModels,
    workbuddyModelsBySource: rt.workbuddyModelsBySource,
    hubDir: rt.hubDir,
    cliReady: true,
    profileLock,
    runCliTask: runCliTask as never,
  });
  return { rt, tasks };
}

function okResult(model: string): any {
  return {
    text: 'ok',
    sessionId: 'sess-1',
    model,
    usage: { input: 1, output: 1, cached: 0, reasoning: 0, creditsUsed: 0, costUsd: 0 },
    durationMs: 1,
    exitCode: 0,
  };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function asLease(result: WorkbuddyProfileLease | WorkbuddyProfileBusyResult): WorkbuddyProfileLease {
  expect(result.ok).toBe(true);
  return result as WorkbuddyProfileLease;
}

function asBusy(result: WorkbuddyProfileLease | WorkbuddyProfileBusyResult): WorkbuddyProfileBusyResult {
  expect(result.ok).toBe(false);
  return result as WorkbuddyProfileBusyResult;
}

describe('REQ-002 WorkBuddy profile concurrency lock', () => {
  it('derives edition-scoped keys with accountKey > profileDir > default precedence', () => {
    const dir = makeTempDir('agy-wb-key-');
    const keyFromDir = workbuddyProfileLockKey({ edition: 'cn', profileDir: dir });
    const keyFromDirSlash = workbuddyProfileLockKey({ edition: 'cn', profileDir: `${dir}${path.sep}` });
    expect(keyFromDir).toBe(keyFromDirSlash);
    expect(keyFromDir.startsWith('workbuddy:cn:')).toBe(true);
    expect(keyFromDir).not.toBe('workbuddy:cn:default');
    expect(
      workbuddyProfileLockKey({ edition: 'intl', profileDir: dir, accountKey: 'acct-1' }),
    ).toBe('workbuddy:intl:acct-1');
    expect(workbuddyProfileLockKey({ edition: 'workbuddy-cn' })).toBe('workbuddy:workbuddy-cn:default');
    expect(workbuddyProfileLockKey({ edition: 'cn' })).toBe('workbuddy:cn:default');
  });

  it('fails fast on busy, handles same-task reentry, releases idempotently and allows different keys', () => {
    const lock = new WorkbuddyProfileLock();
    const dir = makeTempDir('agy-wb-lock-');
    const key = workbuddyProfileLockKey({ edition: 'cn', profileDir: dir });
    const otherKey = workbuddyProfileLockKey({ edition: 'intl', profileDir: dir });

    const first = asLease(lock.tryAcquire(key, 'task-a', { retryAfterMs: 1234, nowMs: 1000 }));
    expect(lock.isLocked(key)).toBe(true);
    expect(lock.activeCount()).toBe(1);
    expect(lock.getHolder(key)).toMatchObject({ taskId: 'task-a', acquiredAtMs: 1000, retryAfterMs: 1234 });

    const busy = asBusy(lock.tryAcquire(key, 'task-b', { retryAfterMs: 999 }));
    expect(busy).toMatchObject({
      ok: false,
      busy: true,
      holderTaskId: 'task-a',
      acquiredAtMs: 1000,
      retryAfterMs: 1234,
    });

    const reentrant = asLease(lock.tryAcquire(key, 'task-a'));
    reentrant.release();
    expect(lock.getHolder(key)?.taskId).toBe('task-a');

    const other = asLease(lock.tryAcquire(otherKey, 'task-c'));
    expect(lock.activeCount()).toBe(2);

    first.release();
    first.release();
    expect(lock.isLocked(key)).toBe(false);
    expect(lock.activeCount()).toBe(1);

    other.release();
    expect(lock.activeCount()).toBe(0);
  });

  it('supports FIFO waitFor, timeout and AbortSignal cancellation with clean maps', async () => {
    const lock = new WorkbuddyProfileLock();
    const key = workbuddyProfileLockKey({ edition: 'cn', profileDir: makeTempDir('agy-wb-wait-') });

    const holder = asLease(lock.tryAcquire(key, 'holder'));
    const order: string[] = [];
    const p2 = lock.waitFor(key, 't2', { timeoutMs: 1000 }).then((lease) => {
      order.push('t2');
      return lease;
    });
    const p3 = lock.waitFor(key, 't3', { timeoutMs: 1000 }).then((lease) => {
      order.push('t3');
      return lease;
    });
    await Promise.resolve();
    holder.release();
    const l2 = asLease(await p2);
    l2.release();
    const l3 = asLease(await p3);
    l3.release();
    expect(order).toEqual(['t2', 't3']);
    expect(lock.activeCount()).toBe(0);

    const hold2 = asLease(lock.tryAcquire(key, 'holder2'));
    await expect(lock.waitFor(key, 'timeout-waiter', { timeoutMs: 20 })).rejects.toMatchObject({
      code: 'WORKBUDDY_PROFILE_LOCK_TIMEOUT',
    });

    const pre = new AbortController();
    pre.abort();
    await expect(
      lock.waitFor(key, 'pre-aborted', { timeoutMs: 100, signal: pre.signal }),
    ).rejects.toMatchObject({ code: 'ABORTED' });

    const mid = new AbortController();
    const midWait = lock.waitFor(key, 'mid-aborted', { timeoutMs: 1000, signal: mid.signal });
    mid.abort();
    await expect(midWait).rejects.toMatchObject({ code: 'ABORTED' });

    hold2.release();
    const afterAbort = asLease(lock.tryAcquire(key, 'next'));
    afterAbort.release();
    expect(lock.activeCount()).toBe(0);
  });

  it('fails fast with WORKBUDDY_PROFILE_BUSY 409 for the same profile across cwds/no-cwd and no tier fallback', async () => {
    const profileLock = new WorkbuddyProfileLock();
    const gates: Array<{ opts: any; gate: ReturnType<typeof deferred<any>> }> = [];
    const runCliTask = vi.fn(async (opts: any) => {
      const gate = deferred<any>();
      gates.push({ opts, gate });
      return gate.promise;
    });
    const { tasks } = await setupTaskManager(profileLock, runCliTask);
    const cwdA = makeTempDir('agy-wb-cwd-a-');
    const cwdB = makeTempDir('agy-wb-cwd-b-');

    const firstPromise = tasks.runDelegate({ prompt: 'first', engine: 'workbuddy-cn', cwd: cwdA });
    await waitFor(() => gates.length === 1);
    expect(profileLock.activeCount()).toBe(1);

    const busyErr = await tasks
      .runDelegate({ prompt: 'second', engine: 'workbuddy-cn', cwd: cwdB })
      .then(() => null, (error) => error);
    expect(busyErr).toBeInstanceOf(TaskManagerError);
    expect(busyErr).toMatchObject({ code: 'WORKBUDDY_PROFILE_BUSY', status: 409 });
    expect(busyErr.details).toMatchObject({
      holderTaskId: expect.any(String),
      retryAfterMs: 30000,
      hint: expect.any(String),
      edition: 'cn',
      sourceId: 'workbuddy-cn',
    });

    gates[0].gate.resolve(okResult(gates[0].opts.model));
    const firstResult = await firstPromise;
    expect(firstResult.provider).toBe('workbuddy-cn');
    expect(busyErr.details.holderTaskId).toBe(firstResult.taskId);
    expect(profileLock.activeCount()).toBe(0);

    const nextPromise = tasks.runDelegate({ prompt: 'next', engine: 'workbuddy-cn', cwd: cwdA });
    await waitFor(() => gates.length === 2);
    gates[1].gate.resolve(okResult(gates[1].opts.model));
    await expect(nextPromise).resolves.toMatchObject({ provider: 'workbuddy-cn' });

    const noCwdFirst = tasks.runDelegate({ prompt: 'no-cwd-1', engine: 'workbuddy-cn' });
    await waitFor(() => gates.length === 3);
    const noCwdBusy = await tasks
      .runDelegate({ prompt: 'no-cwd-2', engine: 'workbuddy-cn' })
      .then(() => null, (error) => error);
    expect(noCwdBusy).toBeInstanceOf(TaskManagerError);
    expect(noCwdBusy).toMatchObject({ code: 'WORKBUDDY_PROFILE_BUSY', status: 409 });
    gates[2].gate.resolve(okResult(gates[2].opts.model));
    await expect(noCwdFirst).resolves.toMatchObject({ provider: 'workbuddy-cn' });

    const holdPromise = tasks.runDelegate({ prompt: 'hold', engine: 'workbuddy-cn' });
    await waitFor(() => gates.length === 4);
    const tierBusy = await tasks
      .runDelegate({ prompt: 'tier-busy', tier: 'cheap_workhorse' })
      .then(() => null, (error) => error);
    expect(tierBusy).toBeInstanceOf(TaskManagerError);
    expect(tierBusy).toMatchObject({ code: 'WORKBUDDY_PROFILE_BUSY', status: 409 });
    gates[3].gate.resolve(okResult(gates[3].opts.model));
    await expect(holdPromise).resolves.toMatchObject({ provider: 'workbuddy-cn' });
    expect(profileLock.activeCount()).toBe(0);
  });

  it('releases profile lock on abort/failure so the next task can acquire it', async () => {
    const profileLock = new WorkbuddyProfileLock();
    let calls = 0;
    const runCliTask = vi.fn(async (opts: any) => {
      calls += 1;
      if (calls <= 2) throw new CliSubagentError('ABORTED', 'simulated abort');
      return okResult(opts.model);
    });
    const { tasks } = await setupTaskManager(profileLock, runCliTask);
    await expect(tasks.runDelegate({ prompt: 'abort-1', engine: 'workbuddy-cn' })).rejects.toBeTruthy();
    expect(profileLock.activeCount()).toBe(0);
    await expect(tasks.runDelegate({ prompt: 'abort-2', engine: 'workbuddy-cn' })).rejects.toBeTruthy();
    expect(profileLock.activeCount()).toBe(0);
    await expect(tasks.runDelegate({ prompt: 'after', engine: 'workbuddy-cn' })).resolves.toMatchObject({
      provider: 'workbuddy-cn',
    });
    expect(profileLock.activeCount()).toBe(0);
  });

  it('allows different WorkBuddy editions to run concurrently', async () => {
    const profileLock = new WorkbuddyProfileLock();
    const gates: Array<{ opts: any; gate: ReturnType<typeof deferred<any>> }> = [];
    const runCliTask = vi.fn(async (opts: any) => {
      const gate = deferred<any>();
      gates.push({ opts, gate });
      return gate.promise;
    });
    const { tasks } = await setupTaskManager(profileLock, runCliTask);
    const pCn = tasks.runDelegate({ prompt: 'cn', engine: 'workbuddy-cn' });
    const pIntl = tasks.runDelegate({ prompt: 'intl', engine: 'workbuddy-intl' });
    await waitFor(() => gates.length === 2);
    expect(profileLock.activeCount()).toBe(2);
    for (const entry of gates) entry.gate.resolve(okResult(entry.opts.model));
    const results = await Promise.all([pCn, pIntl]);
    expect(results.map((result) => result.provider).sort()).toEqual(['workbuddy-cn', 'workbuddy-intl']);
    expect(profileLock.activeCount()).toBe(0);
  });
});
