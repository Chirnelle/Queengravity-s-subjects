import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { HubStateStore } from '../hub/stateStore';
import { QuotaManager } from '../hub/quota';
import { TaskManager } from '../hub/taskManager';
import {
  ProviderGroupScheduler,
  ProviderGroupSchedulerError,
} from '../hub/providerGroupScheduler';
import { createHubRuntime } from '../hub/index';
import type { GroupJobSnapshot } from '../hub/types';

const tempDirs: string[] = [];
const runtimes: Array<{ stop(): Promise<void> }> = [];

function makeTempDir(prefix = 'agy-req054-sched-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

type FetchHandler = (url: string, init: RequestInit) => Promise<Response>;

function makeFixture(options: {
  providerIds?: string[];
  maxGroupConcurrency?: number;
  maxConcurrencyPerProvider?: number;
} = {}) {
  const dataDir = makeTempDir();
  const hubDir = path.join(dataDir, 'hub');
  fs.mkdirSync(hubDir, { recursive: true });
  const providers = [
    {
      id: 'groq_free',
      label: 'Groq Free',
      driver: 'api_agent',
      quota_driver: 'rate_limit',
      api_format: 'openai',
      base_url: 'https://api.groq.invalid/v1',
      api_key_ref: 'env:GROQ_KEY',
      models: [{ id: 'groq-model', context_window: 100000, is_free: true }],
    },
    {
      id: 'google_gemini',
      label: 'Google Gemini',
      driver: 'api_agent',
      quota_driver: 'rate_limit',
      api_format: 'openai',
      base_url: 'https://api.gemini.invalid/v1',
      api_key_ref: 'env:GEMINI_KEY',
      models: [{ id: 'gemini-model', context_window: 100000, is_free: true }],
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
      id: 'qoder-cn',
      label: 'Qoder CN',
      driver: 'cli_subagent',
      quota_driver: 'provider_checkin',
      models: [{ id: 'qoder-auto', context_window: 100000, is_free: true }],
    },
    {
      id: 'qoder-global',
      label: 'Qoder Global',
      driver: 'cli_subagent',
      quota_driver: 'provider_checkin',
      models: [{ id: 'qoder-auto', context_window: 100000, is_free: true }],
    },
    {
      id: 'workbuddy-intl',
      label: 'WorkBuddy INTL',
      driver: 'cli_subagent',
      quota_driver: 'oauth_credits',
      models: [{ id: 'wb-default', context_window: 200000, is_free: true }],
    },
  ];
  fs.writeFileSync(path.join(hubDir, 'providers.json'), JSON.stringify({ version: 1, providers }), 'utf8');
  fs.writeFileSync(
    path.join(hubDir, 'tiers.json'),
    JSON.stringify({
      version: 1,
      tiers: {
        free_first: {
          label: 'Free First',
          chain: ['groq_free:groq-model', 'google_gemini:gemini-model'],
          fallback_on: ['429', '503', 'timeout', 'quota_exhausted', 'error'],
        },
      },
    }),
    'utf8',
  );
  const env = {
    GROQ_KEY: 'sk-groq-super-secret-1234567890',
    GEMINI_KEY: 'sk-gemini-super-secret-0987654321',
    DEEPSEEK_KEY: 'sk-deepseek-super-secret-555555',
  } as NodeJS.ProcessEnv;
  const store = new HubStateStore({ dataDir, watch: false, cliReady: true, env });
  const providerIds = options.providerIds ?? ['groq_free', 'google_gemini'];
  store.setProviderGroups({
    'free-pool': {
      id: 'free-pool',
      name: 'Free Pool',
      providerIds,
      enabled: true,
      taskScope: 'readonly_and_simple',
      maxConcurrencyPerProvider: options.maxConcurrencyPerProvider ?? 1,
      maxGroupConcurrency: options.maxGroupConcurrency ?? 1,
      autoBalance: true,
      reconnectBackoffSec: [30, 120, 600],
      updatedAt: 1,
    },
  });
  const quota = new QuotaManager({ store, hubDir });
  let handler: FetchHandler = async () =>
    jsonResponse({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 5, completion_tokens: 3 } });
  const fetchMock = vi.fn((url: string, init?: RequestInit) => handler(String(url), init ?? {}));
  const tasks = new TaskManager({
    store,
    quota,
    cliReady: true,
    fetch: fetchMock as unknown as typeof fetch,
    resolveDeps: { env },
  });
  const providerFacts = (providerId: string) => {
    if (providerId === 'groq_free') return { hasApiKey: true, remaining: 90, limit: 100, remainingRatio: 0.9 };
    if (providerId === 'google_gemini') return { hasApiKey: true, remaining: 50, limit: 100, remainingRatio: 0.5 };
    if (providerId === 'qoder-cn') return { authState: 'no_credential' as const, accountSlots: 1 };
    if (providerId === 'qoder-global') {
      return { authState: 'ok' as const, remaining: 776, limit: 900, remainingRatio: 776 / 900, accountSlots: 1 };
    }
    if (providerId === 'workbuddy-intl') {
      return { authState: 'ok' as const, balance: 36.78, remaining: 36.78, remainingRatio: 0.3678, accountSlots: 1 };
    }
    if (providerId === 'deepseek') return { hasApiKey: true, balance: -0.05 };
    return undefined;
  };
  const changes: number[] = [];
  const scheduler = new ProviderGroupScheduler({
    store,
    tasks,
    providerFacts,
    onChange: () => {
      changes.push(Date.now());
    },
  });
  return {
    dataDir,
    hubDir,
    store,
    quota,
    tasks,
    scheduler,
    fetchMock,
    setHandler: (next: FetchHandler) => {
      handler = next;
    },
    changes,
  };
}

async function waitForTerminal(
  scheduler: ProviderGroupScheduler,
  jobId: string,
  timeoutMs = 4000,
): Promise<GroupJobSnapshot> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const job = scheduler.getJob(jobId);
    if (job && job.status !== 'queued' && job.status !== 'running') return job;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for job ${jobId} (last=${JSON.stringify(scheduler.getJob(jobId))})`);
}

afterEach(async () => {
  for (const rt of runtimes.splice(0)) {
    try {
      await rt.stop();
    } catch {
      /* ignore */
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  vi.restoreAllMocks();
});

describe('REQ-054 ProviderGroupScheduler singleton', () => {
  it('relays 429 to the next provider, shares health across requests, and sanitizes snapshots', async () => {
    const fx = makeFixture();
    fx.setHandler(async (url) => {
      if (url.includes('groq.invalid')) {
        return new Response('rate limited', { status: 429, headers: { 'retry-after': '5' } });
      }
      return jsonResponse({ choices: [{ message: { content: 'gemini ok' } }], usage: { prompt_tokens: 4, completion_tokens: 2 } });
    });

    const start = fx.scheduler.startDispatch({
      groupId: 'free-pool',
      tasks: ['TASK_PROMPT_SENSITIVE_PHRASE_A summarize the diff', 'TASK_PROMPT_SENSITIVE_PHRASE_B list risks'],
    });
    expect(start.acceptedTasks).toBe(2);
    expect(start.eligibleProviders).toEqual(['groq_free', 'google_gemini']);

    const job = await waitForTerminal(fx.scheduler, start.jobId);
    expect(job.status).toBe('completed');
    expect(job.done).toBe(2);
    expect(job.failed).toBe(0);
    expect(job.byProvider).toEqual({ google_gemini: 2 });
    expect(fx.fetchMock.mock.calls.filter(([u]) => String(u).includes('groq.invalid'))).toHaveLength(1);
    expect(fx.fetchMock.mock.calls.filter(([u]) => String(u).includes('gemini.invalid'))).toHaveLength(2);

    // Health/cooldown persisted in the singleton manager and visible in runtime snapshot.
    const snap = fx.scheduler.getRuntimeSnapshot();
    expect(snap.groupsHealth['free-pool']?.groq_free?.state).toBe('cooldown');
    expect(snap.groupsHealth['free-pool']?.google_gemini?.state).toBe('ok');
    expect(snap.activeJobs).toHaveLength(0);
    expect(snap.recentJobs[0]?.jobId).toBe(job.jobId);
    const serialized = JSON.stringify(snap);
    expect(serialized).not.toContain('sk-groq-super-secret');
    expect(serialized).not.toContain('sk-gemini-super-secret');
    expect(serialized).not.toContain('TASK_PROMPT_SENSITIVE_PHRASE');

    // A second request shares the cooled-down health and skips groq entirely.
    const second = fx.scheduler.startDispatch({ groupId: 'free-pool', tasks: ['second request task'] });
    expect(second.eligibleProviders).toEqual(['google_gemini']);
    expect(second.skippedProviders).toContainEqual({ id: 'groq_free', reason: 'COOLDOWN_ACTIVE' });
    const job2 = await waitForTerminal(fx.scheduler, second.jobId);
    expect(job2.status).toBe('completed');
    expect(fx.fetchMock.mock.calls.filter(([u]) => String(u).includes('groq.invalid'))).toHaveLength(1);
    expect(fx.changes.length).toBeGreaterThan(0);
  });

  it('exhausts quickly with status exhausted when every group provider fails', async () => {
    const fx = makeFixture({ providerIds: ['groq_free'] });
    fx.setHandler(async () => new Response('rate limited', { status: 429, headers: { 'retry-after': '10' } }));
    const started = Date.now();
    const start = fx.scheduler.startDispatch({
      groupId: 'free-pool',
      tasks: ['first failing task', 'second failing task', 'third failing task'],
    });
    const job = await waitForTerminal(fx.scheduler, start.jobId);
    expect(job.status).toBe('exhausted');
    expect(job.done).toBe(0);
    expect(job.failed).toBe(3);
    expect(fx.fetchMock).toHaveBeenCalledTimes(1);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(fx.scheduler.getRuntimeSnapshot().groupsHealth['free-pool']?.groq_free?.state).toBe('cooldown');
  });

  it('cancels an active job and aborts the in-flight provider signal', async () => {
    const fx = makeFixture({ providerIds: ['groq_free'] });
    let seenSignal: AbortSignal | undefined;
    let fetchStarted!: () => void;
    const waitStarted = new Promise<void>((resolve) => {
      fetchStarted = resolve;
    });
    fx.setHandler((_url, init) => {
      seenSignal = init.signal ?? undefined;
      fetchStarted();
      return new Promise<Response>((_resolve, reject) => {
        const onAbort = () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        };
        if (init.signal?.aborted) onAbort();
        else init.signal?.addEventListener('abort', onAbort, { once: true });
      });
    });
    const start = fx.scheduler.startDispatch({ groupId: 'free-pool', tasks: ['long running task'] });
    await waitStarted;
    expect(fx.scheduler.cancelJob(start.jobId)).toBe(true);
    expect(fx.scheduler.cancelJob('missing-job')).toBe(false);
    const job = await waitForTerminal(fx.scheduler, start.jobId);
    expect(job.status).toBe('cancelled');
    expect(seenSignal?.aborted).toBe(true);
    expect(fx.scheduler.getRuntimeSnapshot().activeJobs).toHaveLength(0);
  });

  it('enforces Solo 409 and BOSS packet 409 gates', () => {
    const fx = makeFixture();
    fx.store.setArchitectureMode('solo');
    try {
      fx.scheduler.startDispatch({ groupId: 'free-pool', tasks: ['solo task'] });
      throw new Error('expected Solo rejection');
    } catch (error) {
      expect(error).toBeInstanceOf(ProviderGroupSchedulerError);
      expect(error).toMatchObject({ code: 'SOLO_MODE_ACTIVE', status: 409 });
    }
    expect(fx.fetchMock).not.toHaveBeenCalled();

    fx.store.setArchitectureMode('boss');
    try {
      fx.scheduler.startDispatch({ groupId: 'free-pool', tasks: ['boss task without packet'] });
      throw new Error('expected BOSS rejection');
    } catch (error) {
      expect(error).toBeInstanceOf(ProviderGroupSchedulerError);
      expect(error).toMatchObject({ code: 'BOSS_PACKET_REQUIRED', status: 409 });
    }
    expect(fx.fetchMock).not.toHaveBeenCalled();
  });

  it('syncs eligible logged-in providers into the free pool and reports ineligible reasons', () => {
    const fx = makeFixture({ providerIds: ['groq_free'] });
    const result = fx.scheduler.syncEligibleToGroup('free-pool');
    expect(result.added).toEqual(expect.arrayContaining(['google_gemini', 'qoder-global', 'workbuddy-intl']));
    expect(result.added).not.toContain('qoder-cn');
    expect(result.added).not.toContain('deepseek');
    expect(result.skipped).toContainEqual({ id: 'qoder-cn', reason: 'AUTH_REQUIRED' });
    expect(result.skipped).toContainEqual({ id: 'deepseek', reason: 'DEEPSEEK_FORBIDDEN' });
    const persisted = fx.store.getProviderGroups()['free-pool'];
    expect(persisted?.providerIds).toEqual(expect.arrayContaining(['google_gemini', 'qoder-global', 'workbuddy-intl']));

    const runtime = fx.scheduler.getRuntimeSnapshot();
    expect(runtime.eligibility.qoder_global ?? runtime.eligibility['qoder-global']).toMatchObject({
      eligible: true,
      reason: 'READY',
    });
    expect(runtime.eligibility['qoder-cn']).toMatchObject({ eligible: false, reason: 'AUTH_REQUIRED' });
    expect(runtime.eligibility['workbuddy-intl']).toMatchObject({ eligible: true, reason: 'READY' });
  });

  it('projects providerGroupRuntime through HubRuntime snapshot and disposes on stop', async () => {
    const dataDir = makeTempDir();
    const runtime = await createHubRuntime({
      dataDir,
      cliReady: true,
      watch: false,
      env: {} as NodeJS.ProcessEnv,
      autoPricingRefresh: false,
    });
    runtimes.push(runtime);
    expect(runtime.groupScheduler).toBeInstanceOf(ProviderGroupScheduler);
    const snapshot = runtime.getPublicSnapshot();
    expect(snapshot.providerGroupRuntime).toBeDefined();
    expect(snapshot.providerGroupRuntime?.groupsHealth).toBeTypeOf('object');
    expect(snapshot.providerGroupRuntime?.eligibility).toBeTypeOf('object');
    expect(Array.isArray(snapshot.providerGroupRuntime?.activeJobs)).toBe(true);
    expect(Array.isArray(snapshot.providerGroupRuntime?.recentJobs)).toBe(true);
    await runtime.stop();
    runtimes.pop();
  });
});
