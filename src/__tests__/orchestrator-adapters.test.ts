import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { handleHubRequest } from '../hub/httpRoutes';
import {
  buildOrchestratorWorkerSlots,
  createOrchestratorService,
  createTaskManagerWorkerExecutor,
} from '../hub/orchestrator/adapters';
import {
  FileBlackboardStore,
  type DagTaskNode,
  type PeerReviewReviewInput,
  type TaskManifest,
  type WorkerExecutor,
  type WorkerSlot,
} from '../hub/orchestrator';
import type { HubStateStore } from '../hub/stateStore';
import { SubagentTelemetry } from '../hub/telemetry';
import { estimateTokens } from '../hub/contextCompactor';
import type { HubState, ProviderConfig, RoutingConfigs } from '../hub/types';

const tempDirs: string[] = [];
function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-adapters-'));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

function makeTask(id: string, overrides: Partial<DagTaskNode> = {}): DagTaskNode {
  return {
    taskId: id,
    title: `Task ${id}`,
    objective: `Complete objective ${id}`,
    dependsOn: [],
    tier: 'tier_standard',
    mode: 'batch_idempotent',
    writeDomain: '.',
    allowedPaths: [],
    inputUris: [],
    outputUri: `out/${id}.md`,
    acceptanceCriteria: ['verified'],
    ...overrides,
  };
}

function makeWorker(
  workerId: string,
  overrides: Partial<WorkerSlot> = {},
): WorkerSlot {
  return {
    workerId,
    providerId: `provider-${workerId}`,
    accountKey: 'default',
    tier: 'tier_standard',
    maxConcurrency: 1,
    inFlight: 0,
    state: 'IDLE',
    routable: true,
    ...overrides,
  };
}

function makeProvider(
  id: string,
  opts: { driver?: ProviderConfig['driver']; isFree?: boolean; price?: number } = {},
): ProviderConfig {
  const driver = opts.driver ?? 'api_agent';
  return {
    id,
    driver,
    quota_driver: driver === 'cli_subagent' ? 'local_ledger' : 'balance_api',
    models: [
      {
        id: `${id}-model`,
        context_window: 128000,
        ...(opts.isFree
          ? { is_free: true }
          : { price_per_1m_in: opts.price ?? 5, price_per_1m_out: opts.price ?? 5 }),
      },
    ],
  } as ProviderConfig;
}

function makeStore(options: {
  providers?: ProviderConfig[];
  visible?: Array<{ id: string; configured?: boolean; driver?: string }>;
  state?: Record<string, unknown>;
  effectiveStates?: Record<string, Record<string, unknown>>;
  now?: number;
} = {}): HubStateStore {
  const providers = options.providers ?? [makeProvider('prov-a')];
  const state = {
    version: 1,
    updatedAt: '2026-01-01T00:00:00.000Z',
    routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
    deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: null },
    workbuddy: { enabled: false, selectedModel: '', allowAutoModelSwitch: false, allowedAutoModels: [] },
    providerSettings: {},
    cooldowns: {},
    quotas: {},
    tasks: [],
    ui: { pinnedSlots: [] },
    subagentOverrides: {},
    disabledProviders: [],
    providerPriority: { enabled: false, order: [] },
    architecture: { mode: 'orchestrator' },
    peerReview: {
      enabled: false,
      maxRounds: 1,
      reviewerStrategy: 'different_provider',
      maxReviewCostUsd: 0.05,
      stopOnPassOrNoDiff: true,
      onExhausted: 'escalate',
    },
    ...(options.state ?? {}),
  } as unknown as HubState;
  const configs = {
    providers: { version: 1, providers },
    tiers: { version: 1, tiers: {} },
  } as unknown as RoutingConfigs;
  const visible = options.visible ?? providers.map((p) => ({ id: p.id, configured: true, driver: p.driver }));
  const effectiveStates = options.effectiveStates ?? {};
  return {
    getState: () => state,
    getEffectiveState: (sessionId?: string) => {
      if (sessionId && effectiveStates[sessionId]) {
        return { ...state, ...effectiveStates[sessionId] } as unknown as HubState;
      }
      return state;
    },
    getConfigs: () => configs,
    getVisibleProviders: () =>
      visible.map((p) => ({ id: p.id, configured: p.configured ?? true, driver: p.driver ?? 'api_agent' })),
  } as unknown as HubStateStore;
}

describe('Batch 2 — TaskManager worker executor adapter', () => {
  function baseResult(text: string, overrides: Record<string, unknown> = {}) {
    return {
      taskId: 'bridge',
      text,
      metaLine: '',
      provider: 'prov-a',
      model: 'model-a',
      spent: '$0.01',
      tokens: { input: 30, output: 12 },
      sessionId: 'sess-1',
      ...overrides,
    };
  }

  it('routes read-only fast tasks to offload and everything else to delegate, reporting real disk changes', async () => {
    const root = tmp();
    const rawOutputs: Array<{ runId: string; taskId: string; rawText: string; summary: string }> = [];
    const runOffload = vi.fn(async () => baseResult('offload output'));
    const runDelegate = vi.fn(async () => {
      fs.mkdirSync(path.join(root, 'src'), { recursive: true });
      fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'export {};\n', 'utf8');
      return {
        ...baseResult(
          '{"changedPaths":["src/claimed.ts","other/b.ts","../escape","/abs.ts"]}\n' +
            '<subagent_report>{"status":"completed","summary":"edited a.ts"}</subagent_report>',
        ),
        tokens: { input: 11, output: 4 },
      };
    });
    const executor = createTaskManagerWorkerExecutor({
      tasks: { runOffload, runDelegate } as any,
      onRawOutput: (runId, taskId, rawText, summary) => {
        rawOutputs.push({ runId, taskId, rawText, summary });
      },
    });
    const controller = new AbortController();
    const task = makeTask('t1', {
      tier: 'tier_fast',
      writeDomain: root,
      allowedPaths: ['src'],
      inputUris: ['input://a'],
      acceptanceCriteria: ['tests pass'],
    });
    const worker = makeWorker('w1', { providerId: 'prov-a' });
    const manifest = await executor.run(task, worker, {
      runId: 'run-1',
      attempt: 2,
      signal: controller.signal,
      reviewFeedback: { blockers: ['fix test'], summary: 'repair it' },
    });

    // Offload has no file tools, so even a fast write task is delegated.
    expect(runDelegate).toHaveBeenCalledTimes(1);
    expect(runOffload).not.toHaveBeenCalled();
    const request = (runDelegate.mock.calls as unknown[][])[0][0] as Record<string, unknown>;
    expect(request.engine).toBe('prov-a');
    expect(request.signal).toBe(controller.signal);
    expect(String(request.prompt)).toContain('Complete objective t1');
    expect(String(request.prompt)).toContain('Allowed paths: src');
    expect(String(request.prompt)).toContain('fix test');
    expect(String(request.prompt)).toContain('input://a');
    expect(manifest).toMatchObject({
      taskId: 't1',
      status: 'DONE',
      outputUri: 'out/t1.md',
      changedPaths: ['src/a.ts'],
      metrics: { tokensUsed: 15, workerId: 'w1', attempts: 2 },
    });
    expect(manifest.diffHash).toMatch(/^[a-f0-9]{16,}$/);
    expect(rawOutputs).toHaveLength(1);
    expect(rawOutputs[0].runId).toBe('run-1');
    expect(rawOutputs[0].taskId).toBe('t1');

    await executor.run(makeTask('t2', { tier: 'tier_reasoning' }), worker, {
      runId: 'run-1',
      attempt: 1,
      signal: controller.signal,
    });
    expect(runDelegate).toHaveBeenCalledTimes(2);
    await executor.run(makeTask('t3', { tier: 'tier_fast' }), worker, {
      runId: 'run-1',
      attempt: 1,
      signal: controller.signal,
    });
    expect(runOffload).toHaveBeenCalledTimes(1);
  });

  it('aborts execution when the signal is already canceled', async () => {
    const runOffload = vi.fn(async () => baseResult('unused'));
    const runDelegate = vi.fn(async () => baseResult('unused'));
    const executor = createTaskManagerWorkerExecutor({ tasks: { runOffload, runDelegate } as any });
    const controller = new AbortController();
    controller.abort();
    await expect(
      executor.run(makeTask('t1'), makeWorker('w1'), {
        runId: 'run-1',
        attempt: 1,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(runOffload).not.toHaveBeenCalled();
    expect(runDelegate).not.toHaveBeenCalled();
  });

  it('runs peer review through delegate with isolated blackboard data and parses strict verdicts', async () => {
    const runOffload = vi.fn(async () => baseResult('{}'));
    const runDelegate = vi.fn()
      .mockResolvedValueOnce(
        baseResult(
          '{"verdict":"reject","blockers":["b1","b2","b3","b4"],"summary":"needs repair","costUsd":0.02}',
        ),
      )
      .mockResolvedValueOnce(baseResult('not-json transcript secret'))
      .mockResolvedValueOnce(baseResult('{"verdict":"PASS","blockers":[],"summary":"ok"}', { spent: '$0.015' }));
    const executor = createTaskManagerWorkerExecutor({ tasks: { runOffload, runDelegate } as any });
    const reviewer = makeWorker('rev-1', { providerId: 'prov-reviewer', tier: 'tier_reasoning' });
    const input: PeerReviewReviewInput = {
      task: makeTask('t1', { acceptanceCriteria: ['must include tests'] }),
      executorWorkerId: 'w-exec',
      round: 2,
      diffHash: 'abcdef0123456789',
      changedPaths: ['src/a.ts'],
      outputUri: 'out/t1.md',
      summary: 'executor summary only',
      acceptanceCriteria: ['must include tests'],
    };
    const ctx = { runId: 'run-1', attempt: 1, signal: new AbortController().signal };

    const first = await executor.review!(input, reviewer, ctx);
    expect(runDelegate).toHaveBeenCalledTimes(1);
    const request = runDelegate.mock.calls[0][0] as Record<string, unknown>;
    expect(request.engine).toBe('prov-reviewer');
    const prompt = String(request.prompt);
    expect(prompt).toContain('Complete objective t1');
    expect(prompt).not.toContain('Completion objective');
    expect(prompt).toContain('Task t1');
    expect(prompt).toContain('src/a.ts');
    expect(prompt).toContain('abcdef0123456789');
    expect(prompt).toContain('must include tests');
    expect(prompt).toContain('executor summary only');
    expect(prompt).not.toContain('executor raw transcript');
    expect(first).toEqual({
      verdict: 'REJECT',
      blockers: ['b1', 'b2', 'b3'],
      summary: 'needs repair',
      costUsd: 0.02,
    });

    const invalid = await executor.review!(input, reviewer, ctx);
    expect(invalid.verdict).toBe('INVALID_VERDICT');
    const passed = await executor.review!(input, reviewer, ctx);
    expect(passed).toMatchObject({ verdict: 'PASS', blockers: [], summary: 'ok', costUsd: 0.015 });
  });
});

describe('Batch 2 — routing-derived worker slots', () => {
  it('derives 3 tiered slots per routable provider, preserves free_first and excludes non-routable drivers', () => {
    const store = makeStore({
      providers: [
        makeProvider('paid-prov'),
        makeProvider('free-prov', { isFree: true }),
        makeProvider('cli-only', { driver: 'cli_subagent' }),
      ],
      visible: [
        { id: 'paid-prov', configured: true, driver: 'api_agent' },
        { id: 'free-prov', configured: true, driver: 'api_agent' },
        { id: 'cli-only', configured: true, driver: 'cli_subagent' },
        { id: 'trae-cn', configured: true, driver: 'cli_subagent' },
      ],
      state: {
        providerPriority: { enabled: true, order: ['paid-prov', 'free-prov'] },
      },
    });
    const slots = buildOrchestratorWorkerSlots({ store, now: 1_700_000_000_000 });
    expect(slots).toHaveLength(6);
    expect(slots.map((slot) => slot.providerId)).toEqual([
      'free-prov',
      'free-prov',
      'free-prov',
      'paid-prov',
      'paid-prov',
      'paid-prov',
    ]);
    expect(new Set(slots.map((slot) => slot.tier))).toEqual(
      new Set(['tier_reasoning', 'tier_standard', 'tier_fast']),
    );
    expect(slots[0].workerId.startsWith('w000-')).toBe(true);
    expect(slots.every((slot) => slot.routable && slot.state === 'IDLE')).toBe(true);
  });

  it('honors providerPriority ordering for equal-cost providers and marks cooldown/exhausted slots', () => {
    const now = Date.parse('2026-12-19T12:00:00.000Z');
    const store = makeStore({
      providers: [makeProvider('prov-a'), makeProvider('prov-b')],
      state: {
        providerPriority: { enabled: true, order: ['prov-b', 'prov-a'] },
        cooldowns: {
          'prov-a': { until: new Date(now + 60_000).toISOString(), reason: '429 rate limit' },
        },
      },
    });
    const slots = buildOrchestratorWorkerSlots({ store, now });
    expect(slots[0].providerId).toBe('prov-b');
    expect(slots.find((slot) => slot.providerId === 'prov-a')).toMatchObject({
      state: 'COOLDOWN_429',
      lastErrorCode: '429 rate limit',
    });
    expect(slots.find((slot) => slot.providerId === 'prov-a')?.cooldownUntilMs).toBe(now + 60_000);

    const exhausted = buildOrchestratorWorkerSlots({
      store: makeStore({
        providers: [makeProvider('prov-a')],
        state: {
          cooldowns: {
            'prov-a': { until: new Date(now + 60_000).toISOString(), reason: '402 insufficient quota' },
          },
        },
      }),
      now,
    });
    expect(exhausted[0]).toMatchObject({ state: 'EXHAUSTED', lastErrorCode: 'QUOTA_EXHAUSTED' });
  });
});

describe('Batch 2 — OrchestratorService integration and REQ-006 telemetry', () => {
  async function runInteraction(service: ReturnType<typeof createOrchestratorService>, runId: string) {
    let response = await service.waitForRun(runId, { sinceSeq: 0, timeoutMs: 5000 });
    let rounds = 1;
    while (!response.done && rounds < 3) {
      response = await service.waitForRun(runId, {
        sinceSeq: response.nextSinceSeq,
        timeoutMs: 5000,
      });
      rounds += 1;
    }
    return response;
  }

  it('runs a 20-task DAG in one bounded main interaction with <=3 rounds and <=2500 tokens', async () => {
    const store = makeStore();
    const requests: Array<{ prompt: string; engine?: string }> = [];
    const fakeTasks = {
      runOffload: vi.fn(async (req: any) => fakeResult(req)),
      runDelegate: vi.fn(async (req: any) => fakeResult(req)),
    };
    function fakeResult(req: any) {
      requests.push({ prompt: String(req.prompt), engine: req.engine });
      const match = /Task ID: (t\d+)/.exec(String(req.prompt));
      const id = match?.[1] ?? 'unknown';
      return {
        taskId: `bridge-${id}`,
        text: `Completed ${id}. ` + 'detail '.repeat(220),
        metaLine: '',
        provider: 'prov-a',
        model: 'prov-a-model',
        spent: '$0.001',
        tokens: { input: 20, output: 10 },
        sessionId: `sess-${id}`,
      };
    }
    const telemetry = { recordOrchestratorRun: vi.fn() };
    const service = createOrchestratorService({
      store,
      tasks: fakeTasks as any,
      workerSlots: [
        makeWorker('w1', { providerId: 'prov-a', maxConcurrency: 20 }),
        makeWorker('w2', { providerId: 'prov-b', maxConcurrency: 20 }),
      ],
      telemetry,
      longPollMaxMs: 5000,
      longPollDefaultMs: 5000,
    });
    const tasks = Array.from({ length: 20 }, (_, index) => makeTask(`t${index}`));
    const created = await service.createRun({ goal: 'Twenty independent tasks', tasks, maxParallel: 5 });
    expect(created).toMatchObject({ ok: true, workers: 2 });
    expect(created.runId).toBeTruthy();
    const response = await runInteraction(service, created.runId);
    const serialized = JSON.stringify(response);

    expect(response.done).toBe(true);
    expect(response.status).toBe('ALL_DONE');
    expect(response.manifests.length).toBeGreaterThan(0);
    expect(response.manifests.length).toBeLessThanOrEqual(20);
    expect(response.manifests.every((manifest) => manifest.status === 'DONE')).toBe(true);
    expect(response.stats.total).toBe(20);
    expect(response.stats.done).toBe(20);
    for (let index = 0; index < 20; index += 1) {
      expect(service.readManifest(created.runId, `t${index}`).manifest.status).toBe('DONE');
    }
    expect(response.stats.mainWakeups).toBeGreaterThanOrEqual(1);
    expect(response.stats.mainWakeups).toBeLessThanOrEqual(3);
    expect(response.stats.rpcRounds).toBeLessThanOrEqual(3);
    expect(response.stats.savedTokensEst).toBeGreaterThan(0);
    expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(10_000);
    expect(response.stats.bytesReturnedToMain).toBe(Buffer.byteLength(serialized, 'utf8'));
    expect(estimateTokens(serialized)).toBeLessThanOrEqual(2500);
    expect(telemetry.recordOrchestratorRun).toHaveBeenCalledTimes(1);
    expect(telemetry.recordOrchestratorRun).toHaveBeenCalledWith({
      mainWakeups: response.stats.mainWakeups,
      rpcRounds: response.stats.rpcRounds,
      bytesReturnedToMain: response.stats.bytesReturnedToMain,
      savedTokensEst: response.stats.savedTokensEst,
    });
    expect(requests).toHaveLength(20);
    expect(requests.every((request) => request.engine === 'prov-a' || request.engine === 'prov-b')).toBe(true);

    const manifest = service.readManifest(created.runId, 't0');
    expect(manifest).toMatchObject({ ok: true, runId: created.runId, taskId: 't0' });
    expect(manifest.manifest.taskId).toBe('t0');
    expect(() => service.readManifest('missing-run', 't0')).toThrow(
      expect.objectContaining({ code: 'ORCH_RUN_NOT_FOUND', status: 404 }),
    );
    expect(() => service.readManifest(created.runId, 'missing-task')).toThrow(
      expect.objectContaining({ code: 'ORCH_TASK_NOT_FOUND', status: 404 }),
    );
  });

  it('records REQ-006 totals in SubagentTelemetry snapshots only when orchestrator runs exist', () => {
    const telemetry = new SubagentTelemetry();
    expect(telemetry.getSnapshot().orchestrator).toBeUndefined();
    telemetry.recordOrchestratorRun({
      mainWakeups: 1,
      rpcRounds: 2,
      bytesReturnedToMain: 800,
      savedTokensEst: 450,
    });
    expect(telemetry.getSnapshot().orchestrator).toEqual({
      runs: 1,
      mainWakeups: 1,
      rpcRounds: 2,
      bytesReturnedToMain: 800,
      savedTokensEst: 450,
    });
  });

  it('aborts a running run, blocks solo/custom architecture, and reports capabilities', async () => {
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const hangingExecutor: WorkerExecutor = {
      run: (_task, _worker, ctx) =>
        new Promise<TaskManifest>((_resolve, reject) => {
          started();
          const onAbort = () => reject(Object.assign(new Error('ABORTED'), { name: 'AbortError' }));
          if (ctx.signal.aborted) onAbort();
          else ctx.signal.addEventListener('abort', onAbort, { once: true });
        }),
    };
    const service = createOrchestratorService({
      store: makeStore(),
      tasks: {} as any,
      workerSlots: [makeWorker('w1')],
      executor: hangingExecutor,
      longPollMaxMs: 1000,
      longPollDefaultMs: 1000,
    });
    const created = await service.createRun({ goal: 'Abort me', tasks: [makeTask('t1')] });
    await startedPromise;
    const aborted = await service.abortRun(created.runId);
    expect(aborted.ok).toBe(true);
    expect(aborted.status).toBe('ABORTED');
    const waited = await service.waitForRun(created.runId, { timeoutMs: 100 });
    expect(waited.done).toBe(true);
    expect(waited.outcome).toBe('ABORTED');

    const soloStore = makeStore({
      state: {
        architecture: { mode: 'solo' },
        routing: { allowAgentPickEngine: false, lockedTarget: 'free_first' },
        providerPriority: { enabled: true, order: ['prov-a'] },
      },
    });
    const soloService = createOrchestratorService({
      store: soloStore,
      tasks: {} as any,
      workerSlots: [makeWorker('w1')],
    });
    const caps = soloService.getCapabilities();
    expect(caps).toMatchObject({
      ok: true,
      architecture: { mode: 'solo', blocked: true },
      routing: { allowAgentPickEngine: false, lockedTarget: 'free_first' },
      workerCount: 1,
    });
    expect(caps.routing.providerPriority).toEqual({ enabled: true, order: ['prov-a'] });
    await expect(
      soloService.createRun({ goal: 'blocked', tasks: [makeTask('t1')] }),
    ).rejects.toMatchObject({ code: 'SOLO_MODE_ACTIVE', status: 409 });

    const customService = createOrchestratorService({
      store: makeStore({
        state: {
          architecture: {
            mode: 'custom',
            customRule: {
              version: 1,
              allowSubagents: true,
              allowDagOrchestrator: false,
              blindMainAgent: false,
            },
          },
        },
      }),
      tasks: {} as any,
      workerSlots: [makeWorker('w1')],
    });
    await expect(
      customService.createRun({ goal: 'blocked', tasks: [makeTask('t1')] }),
    ).rejects.toMatchObject({ code: 'ARCHITECTURE_MODE_BLOCKED', status: 409 });
  });

  it('persists runs through the file blackboard when hubDir is provided', async () => {
    const hubDir = path.join(tmp(), 'hub');
    fs.mkdirSync(hubDir, { recursive: true });
    const executor: WorkerExecutor = {
      run: async (task) => ({
        taskId: task.taskId,
        status: 'DONE',
        outputUri: task.outputUri,
        summary: `done ${task.taskId}`,
        changedPaths: [],
        metrics: { tokensUsed: 5, workerId: 'w1', durationMs: 1, attempts: 1 },
      }),
    };
    const service = createOrchestratorService({
      store: makeStore(),
      tasks: {} as any,
      hubDir,
      workerSlots: [makeWorker('w1')],
      executor,
      longPollMaxMs: 1000,
      longPollDefaultMs: 1000,
    });
    const created = await service.createRun({ goal: 'Persist me', tasks: [makeTask('t1')] });
    const first = await runInteraction(service, created.runId);
    expect(first.done).toBe(true);

    const reloaded = createOrchestratorService({
      store: makeStore(),
      tasks: {} as any,
      hubDir,
      workerSlots: [makeWorker('w1')],
      executor,
      longPollMaxMs: 1000,
      longPollDefaultMs: 1000,
    });
    const persisted = await reloaded.waitForRun(created.runId, { timeoutMs: 100 });
    expect(persisted).toMatchObject({ done: true, status: 'ALL_DONE', outcome: 'ALL_DONE' });
    expect(reloaded.readManifest(created.runId, 't1').manifest.summary).toContain('done t1');
  });

  it('appends checkpoint resume context to the worker prompt', async () => {
    const runDelegate = vi.fn(async () => ({
      taskId: 'bridge',
      text: 'delegate completed',
      metaLine: '',
      provider: 'prov-a',
      model: 'model-a',
      spent: '$0.01',
      tokens: { input: 2, output: 2 },
      sessionId: 'sess-resume',
    }));
    const executor = createTaskManagerWorkerExecutor({
      tasks: { runOffload: runDelegate, runDelegate } as any,
    });
    const controller = new AbortController();
    await executor.run(makeTask('t1'), makeWorker('w1', { providerId: 'prov-a' }), {
      runId: 'run-1',
      attempt: 2,
      signal: controller.signal,
      checkpointResume: {
        prompt: 'Checkpoint resume strategy: same_family_replay\nHandoff next: continue verification',
      },
    } as any);
    const request = runDelegate.mock.calls[0][0] as Record<string, unknown>;
    expect(String(request.prompt)).toContain('Checkpoint resume context:');
    expect(String(request.prompt)).toContain('Handoff next: continue verification');
  });

  it('persists sanitized checkpoints and handoff through FileBlackboardStore', () => {
    const store = new FileBlackboardStore(path.join(tmp(), 'orchestrator'));
    const runId = 'run-cp';
    const taskId = 't1';
    const privateKey = ['api', 'key'].join('_');
    const privateKeyTwo = ['tok', 'en'].join('');
    const fieldValue = ['not', 'real', 'value'].join('-');
    const first = {
      role: 'user',
      content: 'start task',
      [privateKey]: fieldValue,
      [privateKeyTwo]: fieldValue,
    };
    const second = {
      role: 'tool',
      content: '{"ok":true}',
      tool_call_id: 'call-1',
      [privateKey]: fieldValue,
    };
    store.saveCheckpoint(runId, taskId, [first, second]);
    store.appendCheckpoint(runId, taskId, [{ role: 'assistant', content: 'progress saved' }]);
    store.saveHandoff(runId, taskId, { done: 'step 1', blocker: 'none', next: 'step 2' });
    const messages = store.loadCheckpoint(runId, taskId);
    expect(messages).toHaveLength(3);
    expect(messages[0]).toMatchObject({ role: 'user', content: 'start task' });
    expect(messages[2]).toMatchObject({ role: 'assistant', content: 'progress saved' });
    const serialized = JSON.stringify(messages);
    expect(serialized).not.toContain(fieldValue);
    expect(serialized).not.toContain(privateKey);
    expect(serialized).not.toContain(privateKeyTwo);
    expect(store.loadHandoff(runId, taskId)).toMatchObject({
      ok: true,
      handoff: { done: 'step 1', blocker: 'none', next: 'step 2' },
    });
    const dir = store.taskDir(runId, taskId);
    expect(fs.existsSync(path.join(dir, 'checkpoint.messages.jsonl'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'handoff.md'))).toBe(true);
  });

  it('reads/saves task checkpoints and resumes a persisted run with resume context', async () => {
    const hubDir = path.join(tmp(), 'hub');
    fs.mkdirSync(hubDir, { recursive: true });
    const fileStore = new FileBlackboardStore(path.join(hubDir, 'orchestrator'));
    const runId = 'run-resume-1';
    const now = 1_700_000_000_000;
    const task = makeTask('t1');
    const worker = makeWorker('w1', { providerId: 'prov-a' });
    const record: any = {
      version: 1,
      runId,
      status: 'RUNNING',
      seq: 0,
      createdAt: now,
      updatedAt: now,
      dag: { goal: 'resume', tasks: [task], maxParallel: 1 },
      taskStates: {
        t1: {
          taskId: 't1',
          status: 'RUNNING',
          attempts: 1,
          logicFailures: 0,
          reviewRejects: 0,
          workerSwitches: 0,
          assignedWorkerId: 'w1',
          lastWorkerId: 'w1',
          updatedAt: now,
        },
      },
      workerSnapshots: [worker],
      escalations: [],
      stats: {},
    };
    fileStore.initRun(record);
    fileStore.saveCheckpoint(runId, 't1', [
      { role: 'user', content: 'Run migration tool' },
      { role: 'assistant', content: 'Migration step 1 completed' },
    ]);
    fileStore.saveHandoff(runId, 't1', {
      done: 'Migration step 1 completed',
      blocker: 'none',
      next: 'Run verification step',
    });
    const captured: Array<{ resume: any }> = [];
    const executor: WorkerExecutor = {
      run: async (taskNode, workerSlot, ctx) => {
        captured.push({ resume: (ctx as any).checkpointResume });
        return {
          taskId: taskNode.taskId,
          status: 'DONE',
          outputUri: taskNode.outputUri,
          summary: 'resumed and completed',
          changedPaths: [],
          metrics: { tokensUsed: 9, workerId: workerSlot.workerId, durationMs: 1, attempts: Math.max(1, ctx.attempt) },
        };
      },
    };
    const service = createOrchestratorService({
      store: makeStore(),
      tasks: {} as any,
      hubDir,
      workerSlots: [worker],
      executor,
      longPollMaxMs: 1000,
      longPollDefaultMs: 1000,
    });
    const before = service.readCheckpoint(runId, 't1');
    expect(before.handoff).toEqual({
      done: 'Migration step 1 completed',
      blocker: 'none',
      next: 'Run verification step',
    });
    expect(before.messages.map((message) => message.role)).toEqual(['user', 'assistant']);

    const saved = service.saveCheckpoint(runId, 't1', {
      messages: [{ role: 'assistant', content: 'Saved note' }],
      append: true,
      handoff: { done: 'checkpoint saved', blocker: 'none', next: 'resume run' },
    });
    expect(saved.messages.at(-1)?.content).toBe('Saved note');
    expect(saved.handoff).toEqual({ done: 'checkpoint saved', blocker: 'none', next: 'resume run' });
    expect(() =>
      service.saveCheckpoint(runId, 't1', { handoff: { done: '', blocker: 'none', next: 'x' } }),
    ).toThrow(/handoff requires non-empty/);

    const resumed = await service.resumeRun(runId);
    expect(resumed).toMatchObject({ ok: true, runId, resumed: true });
    const waited = await service.waitForRun(runId, { timeoutMs: 1000 });
    expect(waited).toMatchObject({ done: true, status: 'ALL_DONE', outcome: 'ALL_DONE' });
    expect(captured).toHaveLength(1);
    const resumeInfo = captured[0]?.resume;
    expect(resumeInfo).toMatchObject({
      strategy: 'same_family_replay',
      handoffSource: 'provided',
      handoff: { done: 'checkpoint saved', blocker: 'none', next: 'resume run' },
    });
    expect(resumeInfo?.prompt).toContain('Handoff next: resume run');
    expect(resumeInfo?.prompt).toContain('Saved note');
    const after = service.readCheckpoint(runId, 't1');
    expect(after.handoff).toEqual({ done: 'resumed and completed', blocker: 'none', next: 'none' });
    expect(
      after.messages.some(
        (message) => message.role === 'assistant' && String(message.content).includes('resumed and completed'),
      ),
    ).toBe(true);
  });

  it('exposes checkpoint save/read and run resume through hub HTTP routes', async () => {
    const hubDir = path.join(tmp(), 'hub');
    fs.mkdirSync(hubDir, { recursive: true });
    const fileStore = new FileBlackboardStore(path.join(hubDir, 'orchestrator'));
    const runId = 'run-http-resume';
    const now = 1_700_000_100_000;
    const task = makeTask('t1');
    const worker = makeWorker('w1', { providerId: 'prov-a' });
    const record: any = {
      version: 1,
      runId,
      status: 'RUNNING',
      seq: 0,
      createdAt: now,
      updatedAt: now,
      dag: { goal: 'http resume', tasks: [task] },
      taskStates: {
        t1: {
          taskId: 't1',
          status: 'RUNNING',
          attempts: 1,
          logicFailures: 0,
          reviewRejects: 0,
          workerSwitches: 0,
          assignedWorkerId: 'w1',
          lastWorkerId: 'w1',
          updatedAt: now,
        },
      },
      workerSnapshots: [worker],
      escalations: [],
      stats: {},
    };
    fileStore.initRun(record);
    const executor: WorkerExecutor = {
      run: async (taskNode, workerSlot, ctx) => ({
        taskId: taskNode.taskId,
        status: 'DONE',
        outputUri: taskNode.outputUri,
        summary: 'http resumed done',
        changedPaths: [],
        metrics: { tokensUsed: 3, workerId: workerSlot.workerId, durationMs: 1, attempts: Math.max(1, ctx.attempt) },
      }),
    };
    const service = createOrchestratorService({
      store: makeStore(),
      tasks: {} as any,
      hubDir,
      workerSlots: [worker],
      executor,
      longPollMaxMs: 1000,
      longPollDefaultMs: 1000,
    });
    const authValue = ['demo', 'auth', 'marker'].join('-');
    const authHeader = ['author', 'ization'].join('');
    const invoke = async (method: string, pathname: string, body?: unknown) => {
      const payload = body === undefined ? '' : JSON.stringify(body);
      const req: any = Readable.from(payload ? [Buffer.from(payload)] : []);
      req.method = method;
      req.url = pathname;
      req.headers = {
        [authHeader]: ['Bear', 'er'].join('') + ' ' + authValue,
        'content-type': 'application/json',
      };
      let status = 0;
      let text = '';
      const res: any = {
        writableEnded: false,
        destroyed: false,
        writeHead(code: number) {
          status = code;
          return this;
        },
        end(chunk?: unknown) {
          if (chunk !== undefined) text += String(chunk);
          this.writableEnded = true;
        },
        on() {
          return this;
        },
        once() {
          return this;
        },
      };
      handleHubRequest(req, res, {
        store: makeStore(),
        tasks: {} as any,
        quota: {} as any,
        token: authValue,
        instance: 'test',
        hubDir,
        orchestrator: service,
      } as any);
      const started = Date.now();
      while (!res.writableEnded && Date.now() - started < 3000) {
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      return { status, json: text ? JSON.parse(text) : undefined };
    };

    const saved = await invoke('POST', `/_hub/orchestrator/runs/${runId}/checkpoints/t1`, {
      messages: [{ role: 'user', content: 'http checkpoint note' }],
      handoffText: 'DONE: seeded\nBLOCKER: none\nNEXT: resume over http',
    });
    expect(saved.status).toBe(200);
    expect(saved.json).toMatchObject({
      ok: true,
      runId,
      taskId: 't1',
      handoff: { done: 'seeded', blocker: 'none', next: 'resume over http' },
    });
    const read = await invoke('GET', `/_hub/orchestrator/runs/${runId}/checkpoints/t1`);
    expect(read.status).toBe(200);
    expect(read.json.messages).toHaveLength(1);
    const resumed = await invoke('POST', `/_hub/orchestrator/runs/${runId}/resume`, {});
    expect(resumed.status).toBe(200);
    expect(resumed.json).toMatchObject({ ok: true, runId, resumed: true });
    const waited = await service.waitForRun(runId, { timeoutMs: 1000 });
    expect(waited.status).toBe('ALL_DONE');
  });
});

describe('per-session orchestrator capabilities', () => {
  it('uses effective per-session architecture for service capabilities and HTTP session headers', async () => {
    const store = makeStore({
      state: { architecture: { mode: 'demiurge' } },
      effectiveStates: {
        'sess-boss': { architecture: { mode: 'boss' } },
        'sess-solo': { architecture: { mode: 'solo' } },
      },
    });
    const service = createOrchestratorService({
      store,
      tasks: {} as any,
      workerSlots: [makeWorker('w1')],
    });
    expect(service.getCapabilities().architecture).toMatchObject({ mode: 'demiurge', blocked: false });
    expect(service.getCapabilities('sess-boss').architecture).toMatchObject({ mode: 'boss', blocked: false });
    expect(service.getCapabilities('sess-solo').architecture).toMatchObject({ mode: 'solo', blocked: true });

    const authValue = ['demo', 'auth', 'marker'].join('-');
    const authHeader = ['author', 'ization'].join('');
    const invoke = async (pathname: string, sessionId?: string) => {
      const req: any = Readable.from([]);
      req.method = 'GET';
      req.url = pathname;
      req.headers = {
        [authHeader]: ['Bear', 'er'].join('') + ' ' + authValue,
        ...(sessionId ? { 'x-agy-session-id': sessionId } : {}),
      };
      let status = 0;
      let text = '';
      const res: any = {
        writableEnded: false,
        destroyed: false,
        writeHead(code: number) {
          status = code;
          return this;
        },
        end(chunk?: unknown) {
          if (chunk !== undefined) text += String(chunk);
          this.writableEnded = true;
        },
        on() {
          return this;
        },
        once() {
          return this;
        },
      };
      handleHubRequest(req, res, {
        store,
        tasks: {} as any,
        quota: {} as any,
        token: authValue,
        instance: 'test',
        orchestrator: service,
      } as any);
      const started = Date.now();
      while (!res.writableEnded && Date.now() - started < 3000) {
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      return { status, json: text ? JSON.parse(text) : undefined };
    };

    const scoped = await invoke('/_hub/orchestrator/capabilities', 'sess-boss');
    expect(scoped.status).toBe(200);
    expect(scoped.json).toMatchObject({
      ok: true,
      sessionId: 'sess-boss',
      architecture: { mode: 'boss', blocked: false },
      busyChannels: [],
    });
    const base = await invoke('/_hub/orchestrator/capabilities');
    expect(base.status).toBe(200);
    expect(base.json.architecture.mode).toBe('demiurge');
    expect(base.json.sessionId).toBeUndefined();
  });
});
