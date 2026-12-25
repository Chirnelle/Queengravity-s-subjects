/**
 * REQ-054 Ticket 04 — HTTP routes + zero-new-IPC wiring for ProviderGroupScheduler.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { createHubRuntime, type HubRuntime } from '../hub/index';
import type { GroupJobSnapshot } from '../hub/types';

vi.setConfig({ testTimeout: 20000, hookTimeout: 20000 });

const tempDirs: string[] = [];
const runtimes: HubRuntime[] = [];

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

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-req054-http-'));
  tempDirs.push(dir);
  return dir;
}

async function startRuntime(): Promise<HubRuntime> {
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
  const rt = await createHubRuntime({
    dataDir,
    port: 0,
    host: '127.0.0.1',
    cliReady: true,
    watch: false,
    env: {
      GROQ_KEY: 'sk-groq-super-secret-http-1234567890',
      GEMINI_KEY: 'sk-gemini-super-secret-http-0987654321',
      DEEPSEEK_KEY: 'sk-deepseek-super-secret-http-555555',
    } as NodeJS.ProcessEnv,
    loadCustomModels: () => [],
    autoPricingRefresh: false,
  });
  runtimes.push(rt);
  rt.store.setProviderGroups({
    'free-pool': {
      id: 'free-pool',
      name: 'Free Pool',
      providerIds: ['groq_free'],
      enabled: true,
      taskScope: 'readonly_and_simple',
      maxConcurrencyPerProvider: 1,
      maxGroupConcurrency: 1,
      autoBalance: true,
      reconnectBackoffSec: [30, 120, 600],
      updatedAt: 1,
    },
    'deepseek-only': {
      id: 'deepseek-only',
      name: 'DeepSeek Only',
      providerIds: ['deepseek'],
      enabled: true,
      taskScope: 'readonly_and_simple',
      maxConcurrencyPerProvider: 1,
      maxGroupConcurrency: 1,
      autoBalance: true,
      reconnectBackoffSec: [30, 120, 600],
      updatedAt: 1,
    },
    'paused-pool': {
      id: 'paused-pool',
      name: 'Paused Pool',
      providerIds: ['groq_free'],
      enabled: false,
      taskScope: 'readonly_and_simple',
      maxConcurrencyPerProvider: 1,
      maxGroupConcurrency: 1,
      autoBalance: true,
      reconnectBackoffSec: [30, 120, 600],
      updatedAt: 1,
    },
  });
  return rt;
}

function request(
  rt: HubRuntime,
  method: 'GET' | 'POST',
  pathname: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? '' : JSON.stringify(body);
    const reqHeaders: Record<string, string | number> = {
      ...(Object.prototype.hasOwnProperty.call(headers, 'Authorization') ? {} : { Authorization: `Bearer ${rt.token}` }),
      ...headers,
      ...(body !== undefined
        ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
        : {}),
    };
    const req = http.request(
      {
        host: '127.0.0.1',
        port: rt.port,
        path: pathname,
        method,
        headers: reqHeaders,
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          text += chunk;
        });
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : undefined });
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

function installPendingOffload(rt: HubRuntime) {
  const calls: Array<Record<string, any>> = [];
  let aborted = false;
  const pending = (req: Record<string, any>) => {
    calls.push(req);
    return new Promise((_resolve, reject) => {
      const onAbort = () => {
        aborted = true;
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      };
      if (req.signal?.aborted) onAbort();
      else req.signal?.addEventListener('abort', onAbort, { once: true });
    });
  };
  (rt.tasks as unknown as { runOffload: typeof pending }).runOffload = pending as never;
  return { calls, wasAborted: () => aborted };
}

async function waitForJobTerminal(
  rt: HubRuntime,
  jobId: string,
  timeoutMs = 4000,
): Promise<GroupJobSnapshot | null> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const job = rt.groupScheduler.getJob(jobId);
    if (job && job.status !== 'queued' && job.status !== 'running') return job;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return rt.groupScheduler.getJob(jobId);
}

const customIpcCompiled = ts.transpileModule(fs.readFileSync(path.resolve('src', 'customIpc.ts'), 'utf8'), {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
    esModuleInterop: true,
  },
}).outputText;

function loadCustomIpc(hub: unknown) {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const deps: Record<string, unknown> = {
    electron: {
      app: { getPath: () => os.tmpdir(), getFileIcon: undefined },
      ipcMain: {
        handle: (channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler),
        on: () => undefined,
      },
      shell: { openExternal: vi.fn(async () => undefined) },
    },
    path,
    'node:path': path,
    'node:child_process': { spawn: vi.fn() },
    './cryptoStore': { encryptString: (v: string) => v, decryptString: (v: string) => v },
    './modelManagement': {
      createModelManager: () => ({ store: { list: () => [] }, get: () => [] }),
    },
    './modelActions': { createModelActions: () => ({}) },
    './hub/iconResolver': {
      createIconResolver: () => ({ resolve: async () => null, clearCache: () => undefined }),
      getProviderLoginUrl: () => undefined,
    },
    './hub/drivers/cliSubagent': {
      launchWorkbuddySilentLogin: vi.fn(),
      resolveCliBinary: vi.fn(() => ({ available: false })),
      resolveCodebuddyBinary: vi.fn(() => ({ available: false })),
    },
    './hub/drivers/qoderTraeCli': {
      buildQoderTraeCliProbeEnv: vi.fn(() => ({})),
      launchQoderTraeOneClickAuth: vi.fn(),
      probeQoderTraeCliModels: vi.fn(),
      qoderTraeFamilyOf: vi.fn(() => undefined),
      resolveQoderTraeCliBinary: vi.fn(() => ({ available: false })),
    },
    './hub/workbuddyProfiles': {
      isWorkbuddyAuthLoggedIn: vi.fn(() => false),
      reconcileWorkbuddyAuthForProfile: vi.fn(),
    },
    './hub/providerGroups': {
      ProviderGroupManager: class {},
      probeAdHocGroup: vi.fn(),
    },
    './hub/providers/types': { parseProviderId: (v: string) => v },
    './hub/providerDelete': { deleteProviderForHub: vi.fn() },
    './hub/providerDiscovery': { discoverProviderModelsForHub: vi.fn() },
    './hub/providerPricing': {
      autoRefreshProviderPricingForHub: vi.fn(),
      refreshProviderPricingForHub: vi.fn(),
    },
    './proxy/deepseekMonitor': {
      getDeepseekStats: () => ({ balance: null }),
      getReasoningEffort: () => ({}),
      getSubagentModel: () => null,
      isDeepseekModel: () => false,
      refreshDeepseekBalance: async () => ({ isAvailable: true, balances: [], fetchedAt: 1 }),
      resetDeepseekSession: () => undefined,
      setReasoningEffort: () => undefined,
      setSessionReasoningEffort: () => undefined,
      setSubagentModel: () => undefined,
      consumeOverlayDumpRequest: () => false,
      recordOverlayDump: () => undefined,
    },
  };
  const moduleObj = { exports: {} as Record<string, any> };
  runInNewContext(customIpcCompiled, {
    module: moduleObj,
    exports: moduleObj.exports,
    require: (id: string) => {
      if (!Object.prototype.hasOwnProperty.call(deps, id)) {
        throw new Error(`Unexpected dependency: ${id}`);
      }
      return deps[id];
    },
    process,
    console: { log: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    URL,
  });
  moduleObj.exports.registerCustomModelHandlers(() => hub);
  const invoke = async (channel: string, ...args: unknown[]) => {
    const handler = handlers.get(channel);
    if (!handler) throw new Error(`No handler for ${channel}`);
    return handler({}, ...args);
  };
  return { invoke, handlers };
}

describe('REQ-054 Ticket 04 — group HTTP routes and IPC wiring', () => {
  it('requires Bearer auth and rejects cross-origin on group routes', async () => {
    const rt = await startRuntime();
    const unauth = await request(rt, 'GET', '/_hub/provider-groups/runtime', undefined, { Authorization: '' });
    expect(unauth.status).toBe(401);
    const badOrigin = await request(rt, 'GET', '/_hub/provider-groups/runtime', undefined, {
      Origin: 'http://evil.example',
    });
    expect(badOrigin.status).toBe(403);
    const ok = await request(rt, 'GET', '/_hub/provider-groups/runtime');
    expect(ok.status).toBe(200);
    expect(ok.body.ok).toBe(true);
    expect(ok.body.runtime.eligibility).toBeTypeOf('object');
    expect(Array.isArray(ok.body.runtime.activeJobs)).toBe(true);
    expect(Array.isArray(ok.body.runtime.recentJobs)).toBe(true);
    const badSession = await request(rt, 'GET', '/_hub/provider-groups/runtime?sessionId=');
    expect(badSession.status).toBe(200);
  });

  it('syncs eligible providers, dispatches (202), reports running job, and cancels via AbortSignal', async () => {
    const rt = await startRuntime();
    const pending = installPendingOffload(rt);

    const syncRes = await request(rt, 'POST', '/_hub/provider-groups/sync-eligible', { groupId: 'free-pool' });
    expect(syncRes.status).toBe(200);
    expect(syncRes.body.ok).toBe(true);
    expect(syncRes.body.added).toContain('google_gemini');
    expect(syncRes.body.added).not.toContain('deepseek');
    expect(syncRes.body.skipped).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'deepseek', reason: 'DEEPSEEK_FORBIDDEN' })]),
    );
    expect(rt.store.getProviderGroups()['free-pool']?.providerIds).toContain('google_gemini');

    const runtimeRes = await request(rt, 'GET', '/_hub/provider-groups/runtime');
    expect(runtimeRes.body.runtime.eligibility.deepseek).toMatchObject({
      eligible: false,
      reason: 'DEEPSEEK_FORBIDDEN',
    });
    expect(runtimeRes.body.runtime.eligibility.groq_free).toMatchObject({ eligible: true, reason: 'READY' });

    const dispatchRes = await request(rt, 'POST', '/_hub/provider-groups/dispatch', {
      groupId: 'free-pool',
      tasks: ['TASK_PROMPT_ONE_HTTP_SECRET', 'TASK_PROMPT_TWO_HTTP_SECRET'],
    });
    expect(dispatchRes.status).toBe(202);
    expect(dispatchRes.body.ok).toBe(true);
    expect(typeof dispatchRes.body.jobId).toBe('string');
    expect(dispatchRes.body.acceptedTasks).toBe(2);
    expect(dispatchRes.body.eligibleProviders).toEqual(expect.arrayContaining(['groq_free', 'google_gemini']));

    const duplicate = await request(rt, 'POST', '/_hub/provider-groups/dispatch', {
      groupId: 'free-pool',
      tasks: ['second concurrent job'],
    });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.code).toBe('GROUP_JOB_ALREADY_RUNNING');
    expect(duplicate.body.jobId).toBe(dispatchRes.body.jobId);

    const jobRes = await request(rt, 'GET', `/_hub/provider-groups/jobs/${dispatchRes.body.jobId}`);
    expect(jobRes.status).toBe(200);
    expect(jobRes.body.job.jobId).toBe(dispatchRes.body.jobId);
    expect(jobRes.body.job.status).toBe('running');
    const jobJson = JSON.stringify(jobRes.body);
    expect(jobJson).not.toContain('TASK_PROMPT_ONE_HTTP_SECRET');
    expect(jobJson).not.toContain('sk-groq-super-secret');

    const snapRes = await request(rt, 'GET', '/_hub/state');
    expect(snapRes.status).toBe(200);
    expect(snapRes.body.providerGroupRuntime).toBeDefined();
    expect(JSON.stringify(snapRes.body)).not.toContain('TASK_PROMPT_ONE_HTTP_SECRET');
    expect(JSON.stringify(snapRes.body)).not.toContain('sk-groq-super-secret');

    // Give the executor a beat to enter the mock, then cancel.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const cancelRes = await request(rt, 'POST', `/_hub/provider-groups/jobs/${dispatchRes.body.jobId}/cancel`, {});
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body).toMatchObject({ ok: true, cancelled: true, jobId: dispatchRes.body.jobId });

    const terminal = await waitForJobTerminal(rt, dispatchRes.body.jobId);
    expect(terminal?.status).toBe('cancelled');
    expect(pending.wasAborted()).toBe(true);
    expect(pending.calls[0]?.pinnedProviderId).toBeTruthy();
    expect(pending.calls[0]?.disableInternalFailover).toBe(true);

    const jobAfter = await request(rt, 'GET', `/_hub/provider-groups/jobs/${dispatchRes.body.jobId}`);
    expect(jobAfter.body.job.status).toBe('cancelled');

    const missingJob = await request(rt, 'GET', '/_hub/provider-groups/jobs/grp_missing');
    expect(missingJob.status).toBe(404);
    expect(missingJob.body.code).toBe('JOB_NOT_FOUND');
    const missingCancel = await request(rt, 'POST', '/_hub/provider-groups/jobs/grp_missing/cancel', {});
    expect(missingCancel.status).toBe(404);
    expect(missingCancel.body.code).toBe('JOB_NOT_FOUND');
  });

  it('maps Solo, BOSS, group, scope, and eligibility errors to HTTP statuses with reason codes', async () => {
    const rt = await startRuntime();

    const noEligible = await request(rt, 'POST', '/_hub/provider-groups/dispatch', {
      groupId: 'deepseek-only',
      tasks: ['blocked deepseek task'],
    });
    expect(noEligible.status).toBe(503);
    expect(noEligible.body).toMatchObject({ ok: false, error: 'NO_ELIGIBLE_PROVIDERS', code: 'NO_ELIGIBLE_PROVIDERS' });
    expect(noEligible.body.skippedProviders).toEqual([
      { id: 'deepseek', reason: 'DEEPSEEK_FORBIDDEN' },
    ]);

    const disabled = await request(rt, 'POST', '/_hub/provider-groups/dispatch', {
      groupId: 'paused-pool',
      tasks: ['paused pool task'],
    });
    expect(disabled.status).toBe(409);
    expect(disabled.body.code).toBe('GROUP_DISABLED');

    const invalid = await request(rt, 'POST', '/_hub/provider-groups/dispatch', {
      groupId: 'free-pool',
      tasks: [],
    });
    expect(invalid.status).toBe(422);
    expect(invalid.body.code).toBe('INVALID_GROUP_TASKS');

    const missing = await request(rt, 'POST', '/_hub/provider-groups/dispatch', {
      groupId: 'does-not-exist',
      tasks: ['task'],
    });
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('GROUP_NOT_FOUND');

    const scope = await request(rt, 'POST', '/_hub/provider-groups/dispatch', {
      groupId: 'free-pool',
      tasks: [{ prompt: 'write task in readonly pool', taskKind: 'complex' }],
    });
    expect(scope.status).toBe(422);
    expect(scope.body.code).toBe('TASK_SCOPE_VIOLATION');

    rt.store.setArchitectureMode('solo');
    const solo = await request(rt, 'POST', '/_hub/provider-groups/dispatch', {
      groupId: 'free-pool',
      tasks: ['solo task'],
    });
    expect(solo.status).toBe(409);
    expect(solo.body.code).toBe('SOLO_MODE_ACTIVE');

    rt.store.setArchitectureMode('boss');
    const boss = await request(rt, 'POST', '/_hub/provider-groups/dispatch', {
      groupId: 'free-pool',
      tasks: ['boss task without packet'],
    });
    expect(boss.status).toBe(409);
    expect(boss.body.code).toBe('BOSS_PACKET_REQUIRED');
    rt.store.setArchitectureMode('demiurge');
  });

  it('reuses hub:set-provider-priority and hub:get-state for sync/dispatch/cancel without new channels', async () => {
    const rt = await startRuntime();
    const pending = installPendingOffload(rt);
    const { invoke, handlers } = loadCustomIpc(rt);

    expect(handlers.has('hub:set-provider-priority')).toBe(true);
    expect(handlers.has('hub:get-state')).toBe(true);
    expect(handlers.has('hub:provider-groups/dispatch')).toBe(false);

    const sync = (await invoke('hub:set-provider-priority', { groupAction: 'sync_eligible' })) as any;
    expect(sync.ok).toBe(true);
    expect(sync.success).toBe(true);
    expect(sync.added).toContain('google_gemini');

    const dispatch = (await invoke('hub:set-provider-priority', {
      groupAction: 'dispatch',
      groupId: 'free-pool',
      tasks: ['IPC_TASK_PROMPT_SECRET'],
    })) as any;
    expect(dispatch.ok).toBe(true);
    expect(dispatch.success).toBe(true);
    expect(typeof dispatch.jobId).toBe('string');
    expect(dispatch.acceptedTasks).toBe(1);

    const state = (await invoke('hub:get-state')) as any;
    expect(state.providerGroupRuntime).toBeDefined();
    expect(state.providerGroupRuntime.activeJobs.map((j: any) => j.jobId)).toContain(dispatch.jobId);
    expect(JSON.stringify(state)).not.toContain('IPC_TASK_PROMPT_SECRET');
    expect(JSON.stringify(state)).not.toContain('sk-groq-super-secret');

    const groupList = (await invoke('hub:set-provider-priority', { groupAction: 'list' })) as any;
    expect(groupList.ok).toBe(true);
    expect(groupList.groups.map((g: any) => g.id)).toContain('free-pool');

    await new Promise((resolve) => setTimeout(resolve, 20));
    const cancel = (await invoke('hub:set-provider-priority', {
      groupAction: 'cancel_job',
      jobId: dispatch.jobId,
    })) as any;
    expect(cancel).toMatchObject({ ok: true, success: true, cancelled: true, jobId: dispatch.jobId });
    const terminal = await waitForJobTerminal(rt, dispatch.jobId);
    expect(terminal?.status).toBe('cancelled');
    expect(pending.wasAborted()).toBe(true);

    const missing = (await invoke('hub:set-provider-priority', {
      groupAction: 'cancel_job',
      jobId: 'grp_nope',
    })) as any;
    expect(missing).toMatchObject({ ok: false, success: false, error: 'JOB_NOT_FOUND' });

    rt.store.setArchitectureMode('solo');
    const solo = (await invoke('hub:set-provider-priority', {
      groupAction: 'dispatch',
      groupId: 'free-pool',
      tasks: ['solo via ipc'],
    })) as any;
    expect(solo).toMatchObject({ ok: false, success: false, code: 'SOLO_MODE_ACTIVE', status: 409 });
  });
});
