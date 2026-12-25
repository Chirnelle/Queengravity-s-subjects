import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HubStateStore } from '../hub/stateStore';
import { QuotaManager } from '../hub/quota';
import { TaskManager } from '../hub/taskManager';
import { ProviderAccountStore } from '../hub/providers/accounts';
import {
  WorkbuddyProfileLock,
  cliAccountLockKey,
  workbuddyProfileLockKey,
} from '../hub/workspaceLock';
import { buildSafePoolSummary } from '../hub/freeProviderCatalog';
import { WORKBUDDY_SOURCE_CN, type HubState, type ProviderConfig } from '../hub/types';
import { getWorkbuddyProfileDir } from '../hub/workbuddyProfiles';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'agy-req028-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore cleanup errors on Windows */
    }
  }
});

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function seedHub(
  dataDir: string,
  providers: ProviderConfig[],
  tiers: Record<string, { chain: string[] }>,
  env: NodeJS.ProcessEnv = {},
) {
  const hubDir = path.join(dataDir, 'hub');
  fs.mkdirSync(hubDir, { recursive: true });
  fs.writeFileSync(
    path.join(hubDir, 'providers.json'),
    JSON.stringify({ version: 1, providers }),
    'utf8',
  );
  const normalizedTiers: Record<string, { label: string; chain: string[]; fallback_on: string[] }> = {};
  for (const [k, v] of Object.entries(tiers)) {
    normalizedTiers[k] = {
      label: k,
      chain: v.chain,
      fallback_on: ['rate_limit', 'quota', 'error', 'timeout', 'context'],
    };
  }
  fs.writeFileSync(
    path.join(hubDir, 'tiers.json'),
    JSON.stringify({ version: 1, tiers: normalizedTiers }),
    'utf8',
  );
  const store = new HubStateStore({ dataDir, watch: false, cliReady: true, env });
  const quota = new QuotaManager({ store, hubDir });
  return { store, quota, hubDir };
}

function makeMockApiFetch(tag: string) {
  return vi.fn(async () => ({
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => ({
      choices: [{ message: { content: `api-ok:${tag}` }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 12, completion_tokens: 8 },
    }),
    text: async () =>
      JSON.stringify({
        choices: [{ message: { content: `api-ok:${tag}` }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 12, completion_tokens: 8 },
      }),
  })) as unknown as typeof fetch;
}

describe('REQ-028: Cross-session busy avoidance & account-safe concurrency', () => {
  it('proactively skips a busy WorkBuddy CN profile in multi-candidate routing and routes to an idle API provider', async () => {
    const dataDir = makeTempDir();
    const providers: ProviderConfig[] = [
      {
        id: 'workbuddy-cn',
        label: 'WorkBuddy CN',
        driver: 'cli_subagent',
        quota_driver: 'oauth_credits',
        models: [{ id: 'glm-5.0', label: 'GLM-5', is_free: true }],
      },
      {
        id: 'opencode',
        label: 'OpenCode',
        driver: 'api_agent',
        quota_driver: 'balance_api',
        api_format: 'openai_chat',
        base_url: 'https://api.opencode.test/v1',
        api_key_ref: 'env:TEST_OPENCODE_KEY',
        models: [{ id: 'gpt-5-nano', label: 'GPT-5 Nano', is_free: true }],
      },
    ];
    const { store, quota, hubDir } = seedHub(
      dataDir,
      providers,
      { heavy_cli: { chain: ['workbuddy-cn:glm-5.0', 'opencode:gpt-5-nano'] } },
      { TEST_OPENCODE_KEY: 'sk-test-123' },
    );

    const profileLock = new WorkbuddyProfileLock();
    const wbProfileDir = getWorkbuddyProfileDir(hubDir, WORKBUDDY_SOURCE_CN);
    const wbLockKey = workbuddyProfileLockKey({ edition: 'cn', profileDir: wbProfileDir });
    // Simulate Session A holding WorkBuddy CN profile lock
    const sessionALease = profileLock.tryAcquire(wbLockKey, 'session-a-task', {
      providerId: 'workbuddy-cn',
    });
    expect(sessionALease.ok).toBe(true);

    const runCliTask = vi.fn();
    const fetchMock = makeMockApiFetch('opencode');

    const tm = new TaskManager({
      store,
      quota,
      hubDir,
      profileLock,
      cliReady: true,
      runCliTask: runCliTask as any,
      fetch: fetchMock,
      resolveDeps: { env: { TEST_OPENCODE_KEY: 'sk-test-123' } },
    });

    // Session B runs in Agent Auto / tier routing (non-explicit)
    const result = await tm.runDelegate({ prompt: 'Run analysis', tier: 'heavy_cli' });
    expect(result.provider).toBe('opencode');
    expect(result.text).toContain('api-ok:opencode');
    // WorkBuddy CLI was never even invoked because busy channel was proactively avoided
    expect(runCliTask).not.toHaveBeenCalled();

    const snap = store.getState().tasks.find((t) => t.taskId === result.taskId);
    expect(snap?.logs.some((l) => l.includes('profile_busy_avoided'))).toBe(true);

    if (sessionALease.ok) sessionALease.release();
  });

  it('preserves WORKBUDDY_PROFILE_BUSY with busyChannels metadata when explicitly locked to a busy single target', async () => {
    const dataDir = makeTempDir();
    const providers: ProviderConfig[] = [
      {
        id: 'workbuddy-cn',
        label: 'WorkBuddy CN',
        driver: 'cli_subagent',
        quota_driver: 'oauth_credits',
        models: [{ id: 'glm-5.0', label: 'GLM-5', is_free: true }],
      },
    ];
    const { store, quota, hubDir } = seedHub(dataDir, providers, {
      heavy_cli: { chain: ['workbuddy-cn:glm-5.0'] },
    });

    const profileLock = new WorkbuddyProfileLock();
    const wbProfileDir = getWorkbuddyProfileDir(hubDir, WORKBUDDY_SOURCE_CN);
    const wbLockKey = workbuddyProfileLockKey({ edition: 'cn', profileDir: wbProfileDir });
    const sessionALease = profileLock.tryAcquire(wbLockKey, 'session-a-task', {
      providerId: 'workbuddy-cn',
    });
    expect(sessionALease.ok).toBe(true);

    const tm = new TaskManager({
      store,
      quota,
      hubDir,
      profileLock,
      cliReady: true,
      runCliTask: vi.fn() as any,
    });

    await expect(
      tm.runDelegate({ prompt: 'Force CN', engine: 'workbuddy-cn' }),
    ).rejects.toMatchObject({
      code: 'WORKBUDDY_PROFILE_BUSY',
      status: 409,
    });

    if (sessionALease.ok) sessionALease.release();
  });

  it('runs two sessions concurrently on distinct isolated Qoder accounts without blocking each other', async () => {
    const dataDir = makeTempDir();
    const fakeHome = makeTempDir('agy-qoder-home-');
    fs.mkdirSync(path.join(fakeHome, '.qoder-cn', '.auth'), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, '.qoder-cn', '.auth', 'user'), '{"u":"acct-a"}', 'utf8');

    const providers: ProviderConfig[] = [
      {
        id: 'qoder-cn',
        label: 'Qoder CN',
        driver: 'cli_subagent',
        quota_driver: 'provider_checkin',
        models: [{ id: 'qoder-auto', label: 'Qoder Auto', is_free: true }],
      },
    ];
    const { store, quota, hubDir } = seedHub(dataDir, providers, {
      heavy_cli: { chain: ['qoder-cn:qoder-auto'] },
    });

    const accountStore = new ProviderAccountStore({ hubDir });
    const imp1 = accountStore.importLocalLoginSnapshot('qoder-cn', {
      accountId: 'acct-1',
      label: 'Qoder #1',
      env: { USERPROFILE: fakeHome, HOME: fakeHome },
    });
    const imp2 = accountStore.importLocalLoginSnapshot('qoder-cn', {
      accountId: 'acct-2',
      label: 'Qoder #2',
      env: { USERPROFILE: fakeHome, HOME: fakeHome },
    });
    expect(imp1.profileDir).not.toBe(imp2.profileDir);

    const profileLock = new WorkbuddyProfileLock();
    const gateA = createDeferred<void>();
    const startedA = createDeferred<void>();
    const observedConfigDirs: string[] = [];

    const runQoderTraeTask = vi.fn(async (opts: any) => {
      observedConfigDirs.push(opts.configDir || 'default');
      if (observedConfigDirs.length === 1) {
        startedA.resolve();
        await gateA.promise;
      }
      return {
        text: `qoder-done:${path.basename(opts.configDir || 'default')}`,
        sessionId: 's-q',
        model: 'qoder-auto',
        tokens: { input: 5, output: 5, total: 10 },
        latencyMs: 10,
        family: 'qoder' as const,
        exitCode: 0,
      };
    });

    const tm = new TaskManager({
      store,
      quota,
      hubDir,
      profileLock,
      providerAccounts: accountStore,
      cliReady: true,
      runQoderTraeTask: runQoderTraeTask as any,
    });

    // Session A starts on acct-1 and pauses inside CLI execution
    const taskA = tm.runDelegate({ prompt: 'Task A', engine: 'qoder-cn' });
    await startedA.promise;

    // While Session A holds acct-1, Session B runs concurrently and automatically picks idle acct-2!
    const resB = await tm.runDelegate({ prompt: 'Task B', engine: 'qoder-cn' });
    expect(resB.provider).toBe('qoder-cn');
    expect(observedConfigDirs.length).toBe(2);
    expect(observedConfigDirs[0]).not.toBe(observedConfigDirs[1]);

    // Release Session A and verify locks clean up
    gateA.resolve();
    const resA = await taskA;
    expect(resA.provider).toBe('qoder-cn');
    expect(tm.getBusyChannels()).toEqual([]);
  });

  it('proactively avoids a single busy Qoder CLI account in multi-candidate routing and exposes secret-free busy channels', async () => {
    const dataDir = makeTempDir();
    const providers: ProviderConfig[] = [
      {
        id: 'qoder-cn',
        label: 'Qoder CN',
        driver: 'cli_subagent',
        quota_driver: 'provider_checkin',
        models: [{ id: 'qoder-auto', label: 'Qoder Auto', is_free: true }],
      },
      {
        id: 'groq',
        label: 'Groq',
        driver: 'api_agent',
        quota_driver: 'rate_limit',
        api_format: 'openai_chat',
        base_url: 'https://api.groq.test/v1',
        api_key_ref: 'env:TEST_GROQ_KEY',
        models: [{ id: 'llama-3.3-70b', label: 'Llama 3.3 70B', is_free: true }],
      },
    ];
    const { store, quota, hubDir } = seedHub(
      dataDir,
      providers,
      { heavy_cli: { chain: ['qoder-cn:qoder-auto', 'groq:llama-3.3-70b'] } },
      { TEST_GROQ_KEY: 'gsk_secret_token_should_never_leak' },
    );

    const profileLock = new WorkbuddyProfileLock();
    const qKey = cliAccountLockKey({ providerId: 'qoder-cn' });
    const lease = profileLock.tryAcquire(qKey, 'other-session-task', { providerId: 'qoder-cn' });
    expect(lease.ok).toBe(true);

    const runQoderTraeTask = vi.fn();
    const fetchMock = makeMockApiFetch('groq');

    const tm = new TaskManager({
      store,
      quota,
      hubDir,
      profileLock,
      cliReady: true,
      runQoderTraeTask: runQoderTraeTask as any,
      fetch: fetchMock,
      resolveDeps: { env: { TEST_GROQ_KEY: 'gsk_secret_token_should_never_leak' } },
    });

    // Check busy visibility before dispatch
    const busyList = tm.getBusyChannels();
    expect(busyList).toHaveLength(1);
    expect(busyList[0].providerId).toBe('qoder-cn');
    expect(busyList[0].holderTaskId).toBe('other-session-task');

    const poolSummary = buildSafePoolSummary(providers, store.getState() as HubState, Date.now(), busyList);
    expect(poolSummary.busyCount).toBe(1);
    const qEntry = poolSummary.providers.find((p) => p.id === 'qoder-cn');
    const gEntry = poolSummary.providers.find((p) => p.id === 'groq');
    expect(qEntry?.busy).toBe(true);
    expect(qEntry?.busyCount).toBe(1);
    expect(gEntry?.busy).toBe(false);
    expect(JSON.stringify(poolSummary)).not.toContain('gsk_secret_token_should_never_leak');

    // Non-explicit routing avoids busy qoder-cn and routes to idle Groq
    const res = await tm.runDelegate({ prompt: 'Quick check', tier: 'heavy_cli' });
    expect(res.provider).toBe('groq');
    expect(res.text).toContain('api-ok:groq');
    expect(runQoderTraeTask).not.toHaveBeenCalled();

    if (lease.ok) lease.release();
  });
});
