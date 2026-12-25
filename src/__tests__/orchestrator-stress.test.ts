import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildOrchestratorWorkerSlots,
  createOrchestratorService,
} from '../hub/orchestrator/adapters';
import type { DagTaskNode, WorkerSlot } from '../hub/orchestrator';
import type { HubStateStore } from '../hub/stateStore';
import { SubagentTelemetry } from '../hub/telemetry';
import { estimateTokens } from '../hub/contextCompactor';
import type { HubState, ProviderConfig, RoutingConfigs } from '../hub/types';
import {
  resolveOrchestratorSummary,
  withResolvedOrchestratorSummary,
  type HubPublicSnapshot,
  type OrchestratorSummary,
} from '../hud/types';
import { renderOverviewPanel } from '../hud/overviewPanel';

const tempDirs: string[] = [];
function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-stress-'));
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

function makeWorker(workerId: string, overrides: Partial<WorkerSlot> = {}): WorkerSlot {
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

function makeProvider(id: string, opts: Record<string, unknown> = {}): ProviderConfig {
  const driver = (opts.driver as ProviderConfig['driver']) ?? 'api_agent';
  const isFree = opts.isFree === true;
  const price = typeof opts.price === 'number' ? opts.price : 5;
  const extra: Record<string, unknown> = { ...opts };
  delete extra.driver;
  delete extra.isFree;
  delete extra.price;
  return {
    id,
    driver,
    quota_driver: driver === 'cli_subagent' ? 'local_ledger' : 'balance_api',
    models: [
      {
        id: `${id}-model`,
        context_window: 128000,
        ...(isFree
          ? { is_free: true }
          : { price_per_1m_in: price, price_per_1m_out: price }),
      },
    ],
    ...extra,
  } as unknown as ProviderConfig;
}

function makeStore(options: {
  providers?: ProviderConfig[];
  visible?: Array<{ id: string; configured?: boolean; driver?: string }>;
  state?: Record<string, unknown>;
  tiers?: Record<string, unknown>;
} = {}): HubStateStore {
  const providers = options.providers ?? [makeProvider('prov-a')];
  const state = {
    version: 1,
    updatedAt: '2026-01-01T00:00:00.000Z',
    routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
    deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: null },
    workbuddy: { enabled: false, selectedModel: '', allowAutoModelSwitch: false, allowedAutoModels: [] },
    workbuddySources: {},
    workbuddyActiveSource: 'workbuddy-cn',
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
    tiers: { version: 1, tiers: options.tiers ?? {} },
  } as unknown as RoutingConfigs;
  const visible =
    options.visible ??
    providers.map((p) => ({ id: p.id, configured: true, driver: p.driver }));
  return {
    getState: () => state,
    getConfigs: () => configs,
    getVisibleProviders: () =>
      visible.map((p) => ({
        id: p.id,
        configured: p.configured ?? true,
        driver: p.driver ?? 'api_agent',
      })),
  } as unknown as HubStateStore;
}

async function waitUntilDone(service: ReturnType<typeof createOrchestratorService>, runId: string) {
  let response = await service.waitForRun(runId, { sinceSeq: 0, timeoutMs: 5000 });
  let rounds = 1;
  while (!response.done && rounds < 3) {
    response = await service.waitForRun(runId, {
      sinceSeq: response.nextSinceSeq,
      timeoutMs: 5000,
    });
    rounds += 1;
  }
  return { response, rounds };
}

function workbuddyProviders(): ProviderConfig[] {
  return [
    makeProvider('workbuddy-cn', {
      driver: 'cli_subagent',
      quota_driver: 'oauth_credits',
      cli_command: 'workbuddy',
      workbuddySource: 'cn',
      models: [{ id: 'workbuddy-default', context_window: 200000 }],
    }),
    makeProvider('workbuddy-intl', {
      driver: 'cli_subagent',
      quota_driver: 'oauth_credits',
      cli_command: 'workbuddy',
      workbuddySource: 'intl',
      models: [{ id: 'workbuddy-default', context_window: 200000 }],
    }),
    makeProvider('deepseek', {
      models: [
        { id: 'deepseek-chat', context_window: 128000 },
        { id: 'deepseek-reasoner', context_window: 128000 },
      ],
    }),
  ];
}

const FREEFIRST_TIERS = {
  free_first: {
    label: 'Free First',
    chain: ['workbuddy-cn:free', 'workbuddy-intl:free', 'deepseek'],
    fallback_on: ['rate_limit', 'quota', 'error', 'timeout', 'context'],
  },
  cheap_workhorse: {
    label: 'Workhorse',
    chain: ['workbuddy-cn:lowcost', 'workbuddy-intl:lowcost', 'deepseek'],
    fallback_on: ['rate_limit', 'quota', 'error', 'timeout', 'context'],
  },
};

describe('Plan A Step 5 — multi-source worker pool mapping', () => {
  it('maps WorkBuddy CN/INTL to per-account slots, gates DeepSeek, and honors profile lock busy', () => {
    const now = 1_700_000_000_000;
    const providers = workbuddyProviders();
    const store = makeStore({
      providers,
      tiers: FREEFIRST_TIERS,
      visible: providers.map((p) => ({ id: p.id, configured: true, driver: p.driver })),
    });

    const defaultSlots = buildOrchestratorWorkerSlots({
      store,
      now,
      defaultMaxConcurrency: 4,
    });
    const wbCn = defaultSlots.filter((slot) => slot.providerId === 'wb-cn:default');
    const wbIntl = defaultSlots.filter((slot) => slot.providerId === 'wb-intl:default');
    expect(wbCn.length).toBeGreaterThan(0);
    expect(wbIntl.length).toBeGreaterThan(0);
    expect(wbCn.length % 3).toBe(0);
    expect(wbIntl.length % 3).toBe(0);
    expect(wbCn.every((slot) => slot.accountKey === 'default' && slot.maxConcurrency === 1)).toBe(true);
    expect(wbIntl.every((slot) => slot.accountKey === 'default' && slot.maxConcurrency === 1)).toBe(true);
    expect(defaultSlots.some((slot) => slot.providerId === 'deepseek')).toBe(false);

    const withDeepseek = buildOrchestratorWorkerSlots({
      store,
      now,
      defaultMaxConcurrency: 4,
      allowDeepseekWorker: true,
    });
    expect(withDeepseek.some((slot) => slot.providerId === 'deepseek')).toBe(true);
    expect(withDeepseek.some((slot) => slot.providerId === 'workbuddy-cn')).toBe(false);

    const multiAccount = buildOrchestratorWorkerSlots({
      store,
      now,
      accountKeysByProvider: { 'workbuddy-cn': ['work', 'personal'] },
    });
    expect(multiAccount.some((slot) => slot.providerId === 'wb-cn:work')).toBe(true);
    expect(multiAccount.some((slot) => slot.providerId === 'wb-cn:personal')).toBe(true);
    expect(multiAccount.some((slot) => slot.providerId === 'wb-cn:default')).toBe(false);

    const busySlots = buildOrchestratorWorkerSlots({
      store,
      now,
      hubDir: tmp(),
      profileLock: { isLocked: () => true } as any,
    });
    const busyWb = busySlots.find((slot) => slot.providerId.startsWith('wb-cn:'));
    expect(busyWb).toMatchObject({
      state: 'ERROR',
      lastErrorCode: 'PROFILE_BUSY',
      cooldownUntilMs: now + 30_000,
    });
  });

  it('preserves free_first and providerPriority, expands API accounts with isolated cooldowns, caps local providers at 1, and redacts raw keys', () => {
    const now = Date.parse('2026-12-19T12:00:00.000Z');
    const local = makeProvider('local-ollama', {
      driver: 'api_agent',
      base_url: 'http://127.0.0.1:11434/v1',
      api_format: 'ollama',
      models: [{ id: 'llama3', context_window: 8192, is_free: true }],
    });
    const store = makeStore({
      providers: [
        makeProvider('paid-prov'),
        makeProvider('free-prov', { isFree: true }),
        local,
        makeProvider('deepseek'),
      ],
      visible: [
        { id: 'paid-prov', configured: true, driver: 'api_agent' },
        { id: 'free-prov', configured: true, driver: 'api_agent' },
        { id: 'local-ollama', configured: true, driver: 'api_agent' },
        { id: 'deepseek', configured: true, driver: 'api_agent' },
        { id: 'trae-cn', configured: true, driver: 'cli_subagent' },
        { id: 'qoder-global', configured: true, driver: 'cli_subagent' },
      ],
      state: { providerPriority: { enabled: true, order: ['paid-prov', 'free-prov'] } },
    });
    const slots = buildOrchestratorWorkerSlots({ store, now, defaultMaxConcurrency: 4 });
    const firstFree = slots.findIndex((slot) => slot.providerId === 'free-prov');
    const firstPaid = slots.findIndex((slot) => slot.providerId === 'paid-prov');
    expect(firstFree).toBeGreaterThanOrEqual(0);
    expect(firstPaid).toBeGreaterThan(firstFree);
    expect(slots.some((slot) => slot.providerId === 'deepseek')).toBe(false);
    expect(slots.some((slot) => /trae|qoder/i.test(slot.providerId))).toBe(false);
    expect(slots.filter((slot) => slot.providerId === 'local-ollama').every((s) => s.maxConcurrency === 1)).toBe(true);

    const multiStore = makeStore({
      providers: [makeProvider('paid-prov')],
      state: {
        cooldowns: {
          'paid-prov:acct-2': { until: new Date(now + 60_000).toISOString(), reason: '429 rate limit' },
        },
      },
    });
    const expanded = buildOrchestratorWorkerSlots({
      store: multiStore,
      now,
      defaultMaxConcurrency: 3,
      accountKeysByProvider: { 'paid-prov': ['acct-1', 'acct-2'] },
    });
    const acct1 = expanded.filter((slot) => slot.accountKey === 'acct-1');
    const acct2 = expanded.filter((slot) => slot.accountKey === 'acct-2');
    expect(acct1.length).toBe(3);
    expect(acct2.length).toBe(3);
    expect(acct1.every((slot) => slot.state === 'IDLE')).toBe(true);
    expect(acct2.every((slot) => slot.state === 'COOLDOWN_429' && slot.cooldownUntilMs === now + 60_000)).toBe(true);

    const keyStore = makeStore({
      providers: [makeProvider('key-prov', { apiKeys: ['sk-test-secret-a', 'sk-test-secret-b'] })],
    });
    const keySlots = buildOrchestratorWorkerSlots({ store: keyStore, now, defaultMaxConcurrency: 2 });
    expect(new Set(keySlots.map((slot) => slot.accountKey))).toEqual(new Set(['key-1', 'key-2']));
    expect(JSON.stringify(keySlots)).not.toContain('sk-test-secret');
  });

  it('normalizes WorkBuddy aliases to TaskManager engines and excludes non-routable metadata from workers', async () => {
    const engines: Array<string | undefined> = [];
    const store = makeStore({
      visible: [
        { id: 'prov-a', configured: true, driver: 'api_agent' },
        { id: 'trae-cn', configured: true, driver: 'cli_subagent' },
        { id: 'qoder-cn', configured: true, driver: 'cli_subagent' },
      ],
    });
    const translations: Array<[string, string]> = [
      ['wb-cn:default', 'workbuddy-cn'],
      ['wb-intl:default', 'workbuddy-intl'],
    ];
    for (const [slotProviderId, expectedEngine] of translations) {
      const fakeRun = vi.fn(async (req: any) => {
        engines.push(req.engine);
        const id = /Task ID: (e\d+)/.exec(String(req.prompt))?.[1] ?? 'unknown';
        return {
          taskId: `bridge-${id}`,
          text: `Completed ${id}.`,
          metaLine: '',
          provider: 'wb',
          model: 'workbuddy-default',
          spent: '$0.001',
          tokens: { input: 5, output: 5 },
          sessionId: `sess-${id}`,
        };
      });
      const service = createOrchestratorService({
        store,
        tasks: { runOffload: fakeRun, runDelegate: fakeRun } as any,
        workerSlots: [
          makeWorker('wb-slot', { providerId: slotProviderId, maxConcurrency: 2 }),
        ],
        longPollMaxMs: 2000,
        longPollDefaultMs: 2000,
      });
      const created = await service.createRun({
        goal: 'Engine alias check',
        tasks: [makeTask('e0')],
        maxParallel: 1,
      });
      const { response } = await waitUntilDone(service, created.runId);
      expect(response.status).toBe('ALL_DONE');
      expect(engines[engines.length - 1]).toBe(expectedEngine);
      if (slotProviderId === 'wb-cn:default') {
        const caps = service.getCapabilities();
        const nonRoutable = (caps as any).nonRoutableWorkers as Array<Record<string, unknown>>;
        expect(Array.isArray(nonRoutable)).toBe(true);
        // Trae/Qoder are routable CLI engines now, so none are reported non-routable.
        expect(nonRoutable.some((entry) => entry.providerId === 'trae-cn')).toBe(false);
        expect(nonRoutable.some((entry) => entry.providerId === 'qoder-cn')).toBe(false);
        const workers = (caps as any).workers as Array<Record<string, unknown>>;
        expect(workers.every((worker) => !/trae|qoder/i.test(String(worker.providerId)))).toBe(true);
      }
    }
  });
});

describe('Plan A Step 5 — HUD read-only orchestrator status and safe abort', () => {
  it('surfaces bounded summary via telemetry bridge, renders read-only card with abort control, and aborts safely', async () => {
    const store = makeStore();
    const telemetry = new SubagentTelemetry();
    let startedCount = 0;
    let notifyStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    const hangingRun = vi.fn(async (req: any) => {
      startedCount += 1;
      if (startedCount === 1) notifyStarted?.();
      return await new Promise((_resolve, reject) => {
        const signal: AbortSignal | undefined = req.signal;
        const abortError = Object.assign(new Error('aborted by hud'), { name: 'AbortError' });
        if (signal?.aborted) {
          reject(abortError);
          return;
        }
        signal?.addEventListener('abort', () => reject(abortError), { once: true });
      });
    });
    const service = createOrchestratorService({
      store,
      tasks: { runOffload: hangingRun, runDelegate: hangingRun } as any,
      workerSlots: [makeWorker('wb1', { providerId: 'wb-cn:default', maxConcurrency: 4 })],
      telemetry,
      longPollMaxMs: 2000,
      longPollDefaultMs: 2000,
    });
    const created = await service.createRun({
      goal: 'HUD abort test',
      tasks: [makeTask('t0'), makeTask('t1')],
      maxParallel: 2,
    });
    await Promise.race([
      started,
      new Promise((_resolve, reject) => setTimeout(() => reject(new Error('worker did not start')), 2000)),
    ]);

    const liveSnapshot = telemetry.getSnapshot();
    expect(liveSnapshot.orchestratorSummary?.activeRuns).toBe(1);
    const synthetic = liveSnapshot.activeSubagents.find(
      (activity) => activity.source === 'orchestrator' && activity.id === created.runId,
    );
    expect(synthetic).toBeTruthy();
    expect((synthetic as any).orchestrator?.runId).toBe(created.runId);

    const hubSnapshot = {
      version: 1,
      state: store.getState(),
      providers: [],
      tiers: {},
      cliReady: true,
      activeSubagents: liveSnapshot.activeSubagents,
    } as unknown as HubPublicSnapshot;
    expect(resolveOrchestratorSummary(hubSnapshot)?.activeRuns).toBe(1);
    const normalized = withResolvedOrchestratorSummary(hubSnapshot);
    expect(normalized?.orchestratorSummary?.runs[0].runId).toBe(created.runId);

    const liveHtml = renderOverviewPanel({
      stats: null,
      snapshot: normalized,
      subagentConfig: null,
      now: Date.now(),
      selectedProviderId: 'overview',
    });
    expect(liveHtml).toContain('data-agy-hub-card="orchestrator"');
    expect(liveHtml).toContain(`data-agy-orchestrator-run="${created.runId}"`);
    expect(liveHtml).toContain('data-agy-hub-control="abort-orchestrator"');
    expect(liveHtml).toContain(`data-agy-hub-value="${created.runId}"`);
    expect(liveHtml).toContain('Orchestrator (read-only)');

    expect(telemetry.abortActivity('missing-run')).toMatchObject({ ok: false });
    const aborted = telemetry.abortActivity(created.runId);
    expect(aborted).toMatchObject({ ok: true });
    const { response } = await waitUntilDone(service, created.runId);
    expect(response.done).toBe(true);
    expect(response.status).toBe('ABORTED');
    await expect(service.abortRun('../escape')).rejects.toMatchObject({
      code: 'ORCH_RUN_NOT_FOUND',
      status: 404,
    });

    const doneSnapshot = telemetry.getSnapshot();
    expect(doneSnapshot.orchestratorSummary?.activeRuns).toBe(0);
    const doneHtml = renderOverviewPanel({
      stats: null,
      snapshot: {
        version: 1,
        state: store.getState(),
        providers: [],
        tiers: {},
        cliReady: true,
        activeSubagents: doneSnapshot.activeSubagents,
      } as unknown as HubPublicSnapshot,
      subagentConfig: null,
      now: Date.now(),
      selectedProviderId: 'overview',
    });
    expect(doneHtml).toContain('data-agy-orchestrator-done="true"');
    expect(doneHtml).not.toContain('abort-orchestrator');
  });

  it('renders cooldown countdowns, rejects unsafe abort ids, and keeps legacy snapshots unchanged', () => {
    const now = 1_800_000_000_000;
    const baseState = makeStore().getState();
    const manualSummary: OrchestratorSummary = {
      generatedAt: now,
      totalRuns: 2,
      activeRuns: 2,
      runs: [
        {
          runId: 'run-cool',
          status: 'RUNNING',
          done: false,
          createdAt: now - 1000,
          updatedAt: now,
          stats: {
            total: 5,
            done: 2,
            escalated: 0,
            skipped: 0,
            workerSwitches: 1,
            logicFailures: 0,
            reviewRejects: 0,
            workerFaults: 2,
            mainWakeups: 1,
            rpcRounds: 1,
            bytesReturnedToMain: 100,
            savedTokensEst: 12345,
          },
          tasks: { total: 5, pending: 1, ready: 0, running: 2, done: 2, failed: 0, skipped: 0, canceled: 0, escalated: 0 },
          workers: [
            {
              workerId: 'w000-wb-cn-default-tier_standard',
              providerId: 'wb-cn:default',
              accountKey: 'default',
              tier: 'tier_standard',
              state: 'COOLDOWN_429',
              maxConcurrency: 1,
              inFlight: 0,
              cooldownUntilMs: now + 45_000,
              lastErrorCode: '429 rate limit',
              routable: true,
            },
            {
              workerId: 'w001-paid-acct-2-tier_standard',
              providerId: 'paid',
              accountKey: 'acct-2',
              tier: 'tier_standard',
              state: 'IDLE',
              maxConcurrency: 4,
              inFlight: 1,
              routable: true,
            },
          ],
        },
        {
          runId: '../evil',
          status: 'RUNNING',
          done: false,
          createdAt: now - 500,
          updatedAt: now,
          stats: {
            total: 1,
            done: 0,
            escalated: 0,
            skipped: 0,
            workerSwitches: 0,
            logicFailures: 0,
            reviewRejects: 0,
            workerFaults: 0,
            mainWakeups: 1,
            rpcRounds: 1,
            bytesReturnedToMain: 10,
            savedTokensEst: 0,
          },
          tasks: { total: 1, pending: 1, ready: 0, running: 0, done: 0, failed: 0, skipped: 0, canceled: 0, escalated: 0 },
          workers: [],
        },
      ],
    };
    const html = renderOverviewPanel({
      stats: null,
      snapshot: {
        version: 1,
        state: baseState,
        providers: [],
        tiers: {},
        cliReady: true,
        orchestratorSummary: manualSummary,
      } as unknown as HubPublicSnapshot,
      subagentConfig: null,
      now,
      selectedProviderId: 'overview',
    });
    expect(html).toContain('data-agy-hub-card="orchestrator"');
    expect(html).toContain('data-agy-orchestrator-tier="tier_standard"');
    expect(html).toContain('COOLDOWN_429 45s');
    expect(html).toContain('paid (acct-2)');
    expect(html).toContain('2/5 (40%)');
    expect(html).toContain('tokens saved ~12k');
    const abortButtonMatches = html.match(/data-agy-hub-control="abort-orchestrator"/g) ?? [];
    expect(abortButtonMatches).toHaveLength(1);
    expect(html).toContain('data-agy-hub-value="run-cool"');
    expect(html).toContain('../evil');
    expect(html).not.toContain('data-agy-hub-value="../evil"');

    const legacyHtml = renderOverviewPanel({
      stats: null,
      snapshot: {
        version: 1,
        state: baseState,
        providers: [],
        tiers: {},
        cliReady: true,
      } as unknown as HubPublicSnapshot,
      subagentConfig: null,
      now,
      selectedProviderId: 'overview',
    });
    expect(legacyHtml).not.toContain('data-agy-hub-card="orchestrator"');
  });
});

describe('Plan A Step 5 — 30-task end-to-end stress and main-agent token budget', () => {
  it('passes 30 tasks with injected 402 rework under bounded interaction and records metrics', async () => {
    const store = makeStore();
    const requests: Array<{ prompt: string; engine?: string }> = [];
    const attempts = new Map<string, number>();
    let faultInjected = false;
    const runTask = vi.fn(async (req: any) => {
      requests.push({ prompt: String(req.prompt), engine: req.engine });
      const id = /Task ID: (s\d+)/.exec(String(req.prompt))?.[1] ?? 'unknown';
      attempts.set(id, (attempts.get(id) ?? 0) + 1);
      if (!faultInjected) {
        faultInjected = true;
        throw { status: 402, message: 'payment required quota exhausted' };
      }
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
    });
    const telemetry = { recordOrchestratorRun: vi.fn() };
    const service = createOrchestratorService({
      store,
      tasks: { runOffload: runTask, runDelegate: runTask } as any,
      workerSlots: [
        makeWorker('w-a', { providerId: 'prov-a', maxConcurrency: 30 }),
        makeWorker('w-b', { providerId: 'prov-b', maxConcurrency: 30 }),
      ],
      telemetry,
      longPollMaxMs: 5000,
      longPollDefaultMs: 5000,
    });
    const tasks = Array.from({ length: 30 }, (_, index) => makeTask(`s${index}`));
    const created = await service.createRun({
      goal: 'Thirty independent stress tasks',
      tasks,
      maxParallel: 6,
    });
    expect(created).toMatchObject({ ok: true, workers: 2 });
    const { response, rounds } = await waitUntilDone(service, created.runId);
    const serialized = JSON.stringify(response);
    const returnedBytes = Buffer.byteLength(serialized, 'utf8');
    const estTokens = estimateTokens(serialized);
    const metrics = {
      tasks: 30,
      requests: requests.length,
      rounds,
      reworkEvents: response.stats.workerFaults,
      switches: response.stats.workerSwitches,
      returnedBytes,
      estTokens,
      mainWakeups: response.stats.mainWakeups,
      rpcRounds: response.stats.rpcRounds,
      savedTokensEst: response.stats.savedTokensEst,
    };
    expect(response.done).toBe(true);
    expect(response.status).toBe('ALL_DONE');
    expect(response.stats.total).toBe(30);
    expect(response.stats.done).toBe(30);
    expect(response.stats.logicFailures).toBe(0);
    expect(response.stats.workerFaults).toBeGreaterThanOrEqual(1);
    expect(response.stats.workerSwitches).toBeGreaterThanOrEqual(1);
    expect(response.manifests.length).toBeGreaterThan(0);
    expect(response.manifests.length).toBeLessThanOrEqual(30);
    expect(response.manifests.every((manifest) => manifest.status === 'DONE')).toBe(true);
    for (let index = 0; index < 30; index += 1) {
      expect(service.readManifest(created.runId, `s${index}`).manifest.status).toBe('DONE');
    }
    expect(metrics.requests).toBeGreaterThanOrEqual(31);
    expect(metrics.rounds).toBeLessThanOrEqual(3);
    expect(metrics.mainWakeups).toBeGreaterThanOrEqual(1);
    expect(metrics.mainWakeups).toBeLessThanOrEqual(3);
    expect(metrics.rpcRounds).toBeLessThanOrEqual(3);
    expect(metrics.savedTokensEst).toBeGreaterThan(0);
    expect(returnedBytes).toBeLessThanOrEqual(10_000);
    expect(response.stats.bytesReturnedToMain).toBe(returnedBytes);
    expect(estTokens).toBeLessThanOrEqual(30_000);
    expect(telemetry.recordOrchestratorRun).toHaveBeenCalledTimes(1);
    expect(telemetry.recordOrchestratorRun).toHaveBeenCalledWith({
      mainWakeups: response.stats.mainWakeups,
      rpcRounds: response.stats.rpcRounds,
      bytesReturnedToMain: response.stats.bytesReturnedToMain,
      savedTokensEst: response.stats.savedTokensEst,
    });
    expect(requests.every((request) => request.engine === 'prov-a' || request.engine === 'prov-b')).toBe(true);
    expect(metrics).toMatchObject({
      tasks: 30,
      rounds: expect.any(Number),
      reworkEvents: expect.any(Number),
      estTokens: expect.any(Number),
    });
  });
});
