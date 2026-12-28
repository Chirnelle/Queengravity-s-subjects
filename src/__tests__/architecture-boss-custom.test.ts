/**
 * REQ-022 — BOSS / Custom full execution semantics, guard regressions and stress tests.
 * Covers policy derivation, Custom rule validation/persistence/routing/execution effects,
 * BOSS dispatch-and-verify (no local implementation), blind manifest returns, and a multi-mode guard loop.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  CONTRACT_VERSION,
  ContractViolationError,
  applyArchitecturePolicyToPacket,
  architecturePromptSuffix,
  assertArchitectureActionAllowed,
  assertDispatchAllowed,
  buildDispatchEnvelope,
  resolveArchitecturePolicy,
  validateTaskPacket,
  type TaskPacket,
} from '../hub/contractV1';
import { HubStateStore, buildMainAgentCompactReturn } from '../hub/stateStore';
import { buildPlanCandidates, resolveRoutingPlan } from '../hub/routingPlan';
import { TaskManager } from '../hub/taskManager';
import { QuotaManager } from '../hub/quota';
import { createHubRuntime, type HubRuntime } from '../hub/index';
import { computeWorkspaceId } from '../hub/bridges/advisorSnapshot';
import type { ArchitectureState, AgentArchitectureMode, CustomArchitectureRule } from '../hub/types';

const dirs: string[] = [];
const runtimes: HubRuntime[] = [];

afterEach(async () => {
  for (const rt of runtimes.splice(0)) {
    try { await rt.stop(); } catch { /* ignore */ }
  }
  for (const dir of dirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  vi.restoreAllMocks();
});

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-arch-req022-'));
  dirs.push(dir);
  return dir;
}

function makeStore(dataDir = makeTempDir()): HubStateStore {
  return new HubStateStore({
    dataDir,
    watch: false,
    cliReady: true,
    env: {} as NodeJS.ProcessEnv,
    loadCustomModels: () => [],
  });
}

async function makeRuntime(): Promise<{ runtime: HubRuntime; dataDir: string }> {
  const dataDir = makeTempDir();
  const runtime = await createHubRuntime({ dataDir, cliReady: true, watch: false, env: {} });
  runtimes.push(runtime);
  return { runtime, dataDir };
}

function hubFetch(port: number, token: string, method: string, pathname: string, body?: unknown): Promise<{ status: number; json: any }> {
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
          ...(payload !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try { resolve({ status: res.statusCode ?? 0, json: JSON.parse(text) }); } catch { resolve({ status: res.statusCode ?? 0, json: text }); }
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function captureViolation(fn: () => unknown): ContractViolationError {
  try {
    fn();
  } catch (error) {
    return error as ContractViolationError;
  }
  throw new Error('Expected function to throw');
}

function makePacket(writeDomain: string, overrides: Partial<TaskPacket> = {}): TaskPacket {
  return {
    packetId: 'pkt-req022',
    title: 'REQ-022 dispatch task',
    objective: 'Implement the requested change',
    writeDomain,
    permissionMode: 'acceptEdits',
    tool: 'delegate_heavy_subagent',
    allowedPaths: ['src/a.ts'],
    allowNoChanges: true,
    inputRefs: [],
    acceptanceCriteria: ['Requirement is implemented and verified'],
    retry: { envRetries: 2, codeRepairRounds: 2, fallbackOn: ['429'] },
    contractVersion: CONTRACT_VERSION,
    ...overrides,
  };
}

const trailer = (fields: Record<string, unknown>): string =>
  `<subagent_report>${JSON.stringify(fields)}</subagent_report>`;

function writeCliFixture(): { store: HubStateStore; tasks: TaskManager; runCliTask: ReturnType<typeof vi.fn>; dataDir: string; hubDir: string } {
  const dataDir = makeTempDir();
  const hubDir = path.join(dataDir, 'hub');
  fs.mkdirSync(hubDir, { recursive: true });
  fs.writeFileSync(
    path.join(hubDir, 'providers.json'),
    JSON.stringify({
      version: 1,
      providers: [
        {
          id: 'workbuddy',
          label: 'WorkBuddy',
          driver: 'cli_subagent',
          quota_driver: 'oauth_credits',
          models: [{ id: 'workbuddy-default', context_window: 200000 }],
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
        tier_fast: { label: 'Fast', chain: ['workbuddy:active'], fallback_on: ['error'] },
        tier_standard: { label: 'Standard', chain: ['workbuddy:active'], fallback_on: ['error'] },
      },
    }),
    'utf8',
  );
  const store = new HubStateStore({ dataDir, watch: false, cliReady: true, env: {} as NodeJS.ProcessEnv });
  store.setWorkbuddyConfig({
    enabled: true,
    selectedModel: 'workbuddy-default',
    maxTurns: 50,
    auth: { state: 'unverified_local', verifiedAt: null },
  });
  const quota = new QuotaManager({ store, hubDir });
  const runCliTask = vi.fn(async (opts: { prompt?: string; maxTurns?: number; compaction?: unknown }) => ({
    text: 'cli done',
    sessionId: 'sess-req022',
    model: 'workbuddy-default',
    usage: { input: 50, output: 20, cached: 0, reasoning: 0, creditsUsed: 1, costUsd: 0 },
    durationMs: 10,
    exitCode: 0,
    compactionCount: 0,
    savedTokensEst: 0,
  }));
  const tasks = new TaskManager({ store, quota, cliReady: true, runCliTask: runCliTask as never });
  return { store, tasks, runCliTask, dataDir, hubDir };
}

const CUSTOM_RULE: CustomArchitectureRule = {
  version: 1,
  allowSubagents: true,
  allowDagOrchestrator: true,
  blindMainAgent: false,
  maxSubagentTurns: 6,
  allowedTiers: ['tier_fast', 'tier_standard'],
  customPromptSnippet: 'Prefer minimal diffs and verify every change.',
};

describe('REQ-022 architecture policy matrix', () => {
  it('resolves distinct policy semantics for Solo, Demiurge, Orchestrator, BOSS and Custom', () => {
    expect(resolveArchitecturePolicy({ mode: 'solo' })).toMatchObject({
      mode: 'solo', allowSubagents: false, allowDagOrchestrator: false, dispatchOnly: false, canImplement: true, requiresPacket: false,
    });
    for (const mode of ['demiurge', 'orchestrator'] as const) {
      expect(resolveArchitecturePolicy({ mode })).toMatchObject({
        mode, allowSubagents: true, allowDagOrchestrator: true, dispatchOnly: false, canImplement: true, requiresPacket: false, blindMainAgent: false,
      });
    }
    expect(resolveArchitecturePolicy({ mode: 'boss' })).toMatchObject({
      mode: 'boss', allowSubagents: true, allowDagOrchestrator: true, blindMainAgent: true,
      dispatchOnly: true, canImplement: false, requiresPacket: true, verificationRequired: true,
    });
    expect(resolveArchitecturePolicy({ mode: 'custom', customRule: CUSTOM_RULE })).toMatchObject({
      mode: 'custom', allowSubagents: true, allowDagOrchestrator: true, blindMainAgent: false,
      dispatchOnly: false, canImplement: true, maxSubagentTurns: 6,
      allowedTiers: ['tier_fast', 'tier_standard'],
      customPromptSnippet: CUSTOM_RULE.customPromptSnippet,
    });
  });

  it('assertArchitectureActionAllowed enforces Solo/Custom/BOSS guards with stable codes', () => {
    const solo = captureViolation(() => assertArchitectureActionAllowed({ mode: 'solo' }, 'dispatch'));
    expect({ code: solo.code, status: solo.status }).toEqual({ code: 'SOLO_MODE_ACTIVE', status: 409 });
    const soloDag = captureViolation(() => assertArchitectureActionAllowed({ mode: 'solo' }, 'dag'));
    expect({ code: soloDag.code, status: soloDag.status }).toEqual({ code: 'SOLO_MODE_ACTIVE', status: 409 });
    expect(() => assertArchitectureActionAllowed({ mode: 'solo' }, 'direct-implement')).not.toThrow();

    const noSub = resolveArchitecturePolicy({ mode: 'custom', customRule: { ...CUSTOM_RULE, allowSubagents: false } });
    const blocked = captureViolation(() => assertArchitectureActionAllowed(noSub, 'dispatch'));
    expect({ code: blocked.code, status: blocked.status }).toEqual({ code: 'ARCHITECTURE_MODE_BLOCKED', status: 409 });
    const noDag = resolveArchitecturePolicy({ mode: 'custom', customRule: { ...CUSTOM_RULE, allowDagOrchestrator: false } });
    const dagBlocked = captureViolation(() => assertArchitectureActionAllowed(noDag, 'dag'));
    expect(dagBlocked.code).toBe('ARCHITECTURE_MODE_BLOCKED');

    const boss = captureViolation(() => assertArchitectureActionAllowed({ mode: 'boss' }, 'direct-implement'));
    expect({ code: boss.code, status: boss.status }).toEqual({ code: 'BOSS_IMPLEMENTATION_FORBIDDEN', status: 409 });
    const bossMode = captureViolation(() => assertArchitectureActionAllowed({ mode: 'boss' }, 'set-direct-mode'));
    expect(bossMode.code).toBe('BOSS_IMPLEMENTATION_FORBIDDEN');
    expect(() => assertArchitectureActionAllowed({ mode: 'boss' }, 'dispatch')).not.toThrow();
    expect(() => assertArchitectureActionAllowed({ mode: 'orchestrator' }, 'dag')).not.toThrow();
    expect(() => assertArchitectureActionAllowed({ mode: 'demiurge' }, 'direct-implement')).not.toThrow();
  });

  it('applies Custom allowedTiers/maxSubagentTurns to packet validation, dispatch guard and envelope', () => {
    const arch: ArchitectureState = { mode: 'custom', customRule: CUSTOM_RULE };
    const base = makePacket(makeTempDir());
    const applied = applyArchitecturePolicyToPacket(base, arch);
    expect(applied.packet).toMatchObject({ tier: 'tier_fast', maxTurns: 6 });
    expect(applied.derivedTier).toBe('tier_fast');
    expect(applied.derivedMaxTurns).toBe(6);
    expect(base.tier).toBeUndefined();

    const rawWithTierAllowed = { ...base, tier: 'tier_standard', maxTurns: 3 };
    expect(validateTaskPacket(rawWithTierAllowed, { architectureState: arch })).toMatchObject({ tier: 'tier_standard', maxTurns: 3 });
    const rawNoTier = { ...base };
    expect(validateTaskPacket(rawNoTier, { architectureState: arch })).toMatchObject({ tier: 'tier_fast', maxTurns: 6 });

    const badTier = captureViolation(() => applyArchitecturePolicyToPacket({ ...base, tier: 'tier_slow' }, arch));
    expect({ code: badTier.code, status: badTier.status }).toEqual({ code: 'ARCHITECTURE_TIER_NOT_ALLOWED', status: 422 });
    const badTurns = captureViolation(() => applyArchitecturePolicyToPacket({ ...base, maxTurns: 9 }, arch));
    expect({ code: badTurns.code, status: badTurns.status }).toEqual({ code: 'ARCHITECTURE_MAX_TURNS_EXCEEDED', status: 422 });

    const guardTier = captureViolation(() => assertDispatchAllowed({ ...base, tier: 'tier_slow' }, { env: {} as NodeJS.ProcessEnv, dirs: [], architectureState: arch }));
    expect(guardTier.code).toBe('ARCHITECTURE_TIER_NOT_ALLOWED');
    const guardSub = captureViolation(() =>
      assertDispatchAllowed(base, {
        env: {} as NodeJS.ProcessEnv,
        dirs: [],
        architectureState: { mode: 'custom', customRule: { ...CUSTOM_RULE, allowSubagents: false } },
      }),
    );
    expect(guardSub.code).toBe('ARCHITECTURE_MODE_BLOCKED');

    const env = buildDispatchEnvelope(base, { architectureState: arch });
    expect(env.packet).toMatchObject({ tier: 'tier_fast', maxTurns: 6 });
    expect(env.request).toMatchObject({ tier: 'tier_fast', maxTurns: 6, architecturePromptApplied: true });
    expect(env.request.prompt).toContain(architecturePromptSuffix(CUSTOM_RULE.customPromptSnippet).trim());
    expect(env.request.prompt.split('Custom architecture rule').length - 1).toBe(1);
    expect(env.architecturePolicy?.mode).toBe('custom');
  });
});

describe('REQ-022 Custom rules affect routing, persistence and CLI execution', () => {
  it('routingPlan derives allowed custom tier, rejects disallowed tier/subagents and propagates Solo/Custom into buildPlanCandidates', () => {
    const { store, dataDir } = writeCliFixture();
    const reloadTarget = dataDir;
    const request = {
      channel: 'hub_mcp' as const,
      tool: 'offload_fast_task' as const,
      estimatedTokens: 10,
      visibleProviderIds: new Set(['workbuddy']),
      cliReady: true,
    };
    store.setArchitectureMode('custom', { customRule: CUSTOM_RULE });
    const plan = resolveRoutingPlan(request, store.getState(), store.getConfigs());
    expect(plan.allowed).toBe(true);
    expect(plan.scope).toMatchObject({ tierId: 'tier_fast', strategy: 'custom_tier', target: 'tier_fast' });
    expect(plan.decisionMeta.tier).toBe('tier_fast');

    const candidates = buildPlanCandidates(request, store.getState(), store.getConfigs());
    expect(candidates.scope.tierId).toBe('tier_fast');
    expect(candidates.rejectedCode).toBeUndefined();

    const explicitBad = resolveRoutingPlan({ ...request, tier: 'tier_slow' }, store.getState(), store.getConfigs());
    expect(explicitBad.allowed).toBe(false);
    expect(explicitBad.decisionMeta.rejectedCode).toBe('ARCHITECTURE_TIER_NOT_ALLOWED');
    expect(buildPlanCandidates({ ...request, tier: 'tier_slow' }, store.getState(), store.getConfigs()).rejectedCode).toBe('ARCHITECTURE_TIER_NOT_ALLOWED');

    const reloaded = new HubStateStore({ dataDir: reloadTarget, watch: false, cliReady: true, env: {} as NodeJS.ProcessEnv });
    expect(resolveArchitecturePolicy(reloaded.getState().architecture)).toMatchObject({
      mode: 'custom', maxSubagentTurns: 6, allowedTiers: ['tier_fast', 'tier_standard'],
      customPromptSnippet: CUSTOM_RULE.customPromptSnippet,
    });

    store.setCustomArchitectureRule({ allowSubagents: false });
    const blocked = resolveRoutingPlan(request, store.getState(), store.getConfigs());
    expect(blocked.decisionMeta.rejectedCode).toBe('ARCHITECTURE_MODE_BLOCKED');
    expect(buildPlanCandidates(request, store.getState(), store.getConfigs()).rejectedCode).toBe('ARCHITECTURE_MODE_BLOCKED');

    store.setArchitectureMode('solo');
    const solo = resolveRoutingPlan(request, store.getState(), store.getConfigs());
    expect(solo.decisionMeta.rejectedCode).toBe('SOLO_MODE_ACTIVE');
    expect(buildPlanCandidates(request, store.getState(), store.getConfigs()).rejectedCode).toBe('SOLO_MODE_ACTIVE');
  });

  it('TaskManager applies Custom prompt suffix + maxSubagentTurns and maps architecture rejections on the CLI path', async () => {
    const { store, tasks, runCliTask } = writeCliFixture();
    store.setArchitectureMode('custom', { customRule: { ...CUSTOM_RULE, maxSubagentTurns: 4 } });

    const result = await tasks.runDelegate({ prompt: 'Refactor the routing guard' });
    expect(result.taskId).toBeTruthy();
    expect(runCliTask).toHaveBeenCalledTimes(1);
    const cliArgs = runCliTask.mock.calls[0][0] as { prompt?: string; maxTurns?: number };
    expect(cliArgs.prompt).toContain('Custom architecture rule:');
    expect(cliArgs.prompt).toContain(CUSTOM_RULE.customPromptSnippet);
    expect(cliArgs.prompt!.split('Custom architecture rule').length - 1).toBe(1);
    expect(cliArgs.maxTurns).toBe(4);

    await expect(tasks.runDelegate({ prompt: 'bad tier', tier: 'tier_slow' })).rejects.toMatchObject({
      code: 'ARCHITECTURE_TIER_NOT_ALLOWED',
      status: 422,
    });
    store.setCustomArchitectureRule({ allowSubagents: false });
    await expect(tasks.runDelegate({ prompt: 'blocked dispatch' })).rejects.toMatchObject({
      code: 'ARCHITECTURE_MODE_BLOCKED',
      status: 409,
    });
    expect(runCliTask).toHaveBeenCalledTimes(1);
  });
});

describe('REQ-022 BOSS dispatch-and-verify and blind manifest HTTP semantics', () => {
  it('BOSS forces packet_only, forbids direct implementation, requires packets and verifies requirement completion', async () => {
    // C1 hard gate: BOSS dispatch requires a claimed manager directive, so seed one and enter lead scope.
    const dataDir = makeTempDir();
    const managerStoreFilePath = path.join(dataDir, 'hub', 'advisor-manager-queue.json');
    const canonicalWs = fs.realpathSync(dataDir);
    fs.mkdirSync(path.dirname(managerStoreFilePath), { recursive: true });
    const nowIso = new Date().toISOString();
    fs.writeFileSync(
      managerStoreFilePath,
      JSON.stringify({
        workspaceId: computeWorkspaceId(canonicalWs),
        items: [
          {
            directiveId: 'dir-boss-1',
            chainId: 'chain-boss-1',
            sessionId: 'sess-boss',
            objective: 'Implement the requested change',
            acceptanceCriteria: ['Requirement is implemented and verified'],
            writeDomain: canonicalWs,
            allowedPaths: ['src'],
            permissionMode: 'acceptEdits',
            snapshotHash: '',
            hopCount: 1,
            maxHops: 2,
            status: 'claimed',
            claimedBy: 'sess-boss',
            claimedAt: nowIso,
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        ],
      }),
      'utf8',
    );
    const runtime = await createHubRuntime({
      dataDir,
      cliReady: true,
      watch: false,
      env: {},
      advisor: { managerStoreFilePath },
    });
    runtimes.push(runtime);
    await runtime.advisorCoordinator.leadEnter({ sessionId: 'sess-boss', workspacePath: dataDir });
    const arch = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/architecture', { mode: 'boss' });
    expect(arch.status).toBe(200);
    expect(arch.json.policy).toMatchObject({ mode: 'boss', dispatchOnly: true, canImplement: false, requiresPacket: true, verificationRequired: true });
    expect(runtime.store.getState().mainAgent?.operatingMode).toBe('packet_only');

    const got = await hubFetch(runtime.port, runtime.token, 'GET', '/_hub/architecture');
    expect(got.status).toBe(200);
    expect(got.json.policy.dispatchOnly).toBe(true);

    const view = await hubFetch(runtime.port, runtime.token, 'GET', '/_hub/main-agent');
    expect(view.json.mainAgent.state.operatingMode).toBe('packet_only');
    expect(view.json.mainAgent.soloGuard.architectureMode).toBe('boss');
    expect(view.json.architecturePolicy.dispatchOnly).toBe(true);

    const direct = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/main-agent/mode', { operatingMode: 'direct' });
    expect(direct.status).toBe(409);
    expect(direct.json.code).toBe('BOSS_IMPLEMENTATION_FORBIDDEN');

    const legacy = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/delegate', { prompt: 'implement directly' });
    expect(legacy.status).toBe(400);
    expect(legacy.json.code).toBe('BOSS_PACKET_REQUIRED');

    const spy = vi.spyOn(runtime.tasks, 'runDelegate').mockResolvedValue({
      taskId: 'task-boss', sessionId: 'sess-boss', text: `RAW-IMPLEMENTATION-BODY\n${trailer({ status: 'completed', summary: 'implemented requirement', changedPaths: [], diffHash: '' })}`,
      provider: 'workbuddy-cn', model: 'workbuddy-default', spent: '0', tokens: { input: 12, output: 7 },
    } as any);
    const res = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/delegate', { packet: makePacket(dataDir) });
    expect(res.status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(res.json.mainAgent).toMatchObject({ mode: 'packet_only', accepted: true, nextAction: 'done' });
    expect(res.json.bossVerification).toMatchObject({ dispatchOnly: true, canImplement: false, verificationRequired: true, verified: true, requirementsImplemented: true });
    expect(res.json.architecturePolicy.dispatchOnly).toBe(true);
    expect(JSON.stringify(res.json)).not.toContain('RAW-IMPLEMENTATION-BODY');

    spy.mockResolvedValue({
      taskId: 'task-boss-fail', text: trailer({ status: 'failed', summary: 'not implemented', failure: { code: 'E_FAIL', kind: 'api/network', terminal: false, retryable: true } }),
      provider: 'workbuddy-cn', model: 'workbuddy-default', spent: '0', tokens: { input: 12, output: 7 },
    } as any);
    const failed = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/delegate', { packet: makePacket(dataDir, { packetId: 'pkt-boss-fail' }) });
    expect(failed.status).toBe(200);
    expect(failed.json.bossVerification).toMatchObject({ verified: false, requirementsImplemented: false });
    expect(failed.json.mainAgent.accepted).toBe(false);
  });

  it('Custom rule controls HTTP dispatch derivation/prompt and blind manifest-only responses', async () => {
    const { runtime, dataDir } = await makeRuntime();
    const arch = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/architecture', {
      mode: 'custom',
      customRule: {
        allowSubagents: true,
        allowDagOrchestrator: false,
        blindMainAgent: true,
        maxSubagentTurns: 5,
        allowedTiers: ['tier_fast'],
        customPromptSnippet: 'Follow the custom verification checklist.',
      },
    });
    expect(arch.status).toBe(200);
    expect(arch.json.policy).toMatchObject({
      mode: 'custom', allowSubagents: true, allowDagOrchestrator: false, blindMainAgent: true, maxSubagentTurns: 5, allowedTiers: ['tier_fast'],
    });

    const spy = vi.spyOn(runtime.tasks, 'runDelegate').mockResolvedValue({
      taskId: 'task-custom', text: `RAW-CUSTOM-DETAIL\n${trailer({ status: 'completed', summary: 'RAW-SUMMARY', changedPaths: [], diffHash: '' })}`,
      provider: 'workbuddy-cn', model: 'workbuddy-default', spent: '0', tokens: { input: 9, output: 4 },
    } as any);
    const res = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/delegate', { packet: makePacket(dataDir) });
    expect(res.status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(1);
    const forwarded = spy.mock.calls[0][0] as { prompt?: string; tier?: string; maxTurns?: number };
    expect(forwarded.prompt).toContain('Follow the custom verification checklist.');
    expect(forwarded.prompt!.split('Custom architecture rule').length - 1).toBe(1);
    expect(forwarded.tier).toBe('tier_fast');
    expect(forwarded.maxTurns).toBe(5);
    expect(res.json.blind).toBe(true);
    expect(res.json.mainAgent.summary).toContain('[manifests-only]');
    expect(res.json.mainAgent.accepted).toBe(true);
    expect(JSON.stringify(res.json)).not.toContain('RAW-CUSTOM-DETAIL');
    expect(JSON.stringify(res.json)).not.toContain('RAW-SUMMARY');

    const compact = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/main-agent/compact-return', {
      report: {
        packetId: 'pkt-c', taskId: 'task-c', status: 'completed', summary: 'RAW-DETAIL-SECRET', changedPaths: ['src/a.ts'],
        diffHash: '', artifacts: [], tokens: { input: 1, output: 1 }, contractVersion: CONTRACT_VERSION,
      },
      acceptance: { accepted: true, reasons: ['ok'] },
    });
    expect(compact.status).toBe(200);
    expect(compact.json.mainAgent.summary).toContain('[manifests-only]');
    expect(compact.json.mainAgent.summary).not.toContain('RAW-DETAIL-SECRET');
    expect(compact.json.mainAgent.changedPaths).toEqual(['src/a.ts']);

    const pureBlind = buildMainAgentCompactReturn({
      report: {
        packetId: 'pkt-p', taskId: 'task-p', status: 'completed', summary: 'raw summary text', changedPaths: ['a.ts', 'b.ts'],
        diffHash: '', artifacts: [], tokens: { input: 1, output: 1 }, contractVersion: CONTRACT_VERSION,
      },
      acceptance: { accepted: true, reasons: ['ok'] },
      rawText: 'raw text body',
      blind: true,
    });
    expect(pureBlind.summary).toContain('[manifests-only]');
    expect(pureBlind.summary).toContain('changedPaths=2');
    expect(pureBlind.summary).not.toContain('raw summary text');

    await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/architecture', {
      mode: 'custom', customRule: { allowSubagents: false, allowDagOrchestrator: false, blindMainAgent: false },
    });
    const blocked = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/offload', { prompt: 'blocked' });
    expect(blocked.status).toBe(409);
    expect(blocked.json.code).toBe('ARCHITECTURE_MODE_BLOCKED');
  });
});

describe('REQ-022 five-mode guard stress regression', () => {
  it('runs 200 mixed-mode policy/guard/routing iterations without contract drift', () => {
    const { store } = writeCliFixture();
    const baseState = store.getState();
    const configs = store.getConfigs();
    const modes: AgentArchitectureMode[] = ['solo', 'demiurge', 'orchestrator', 'boss', 'custom'];
    const packet = makePacket(makeTempDir());
    const request = {
      channel: 'hub_mcp' as const,
      tool: 'offload_fast_task' as const,
      estimatedTokens: 10,
      visibleProviderIds: new Set(['workbuddy']),
      cliReady: true,
    };
    const counts = { soloBlocked: 0, bossDirectBlocked: 0, customBlocked: 0, customDerived: 0, allowed: 0 };
    const iterations = 200;
    for (let i = 0; i < iterations; i += 1) {
      const mode = modes[i % modes.length];
      const customRule: CustomArchitectureRule = {
        ...CUSTOM_RULE,
        allowSubagents: i % 2 === 0,
        allowDagOrchestrator: i % 3 !== 0,
      };
      const architecture: ArchitectureState = mode === 'custom' ? { mode, customRule } : { mode };
      const state = { ...baseState, architecture };
      const policy = resolveArchitecturePolicy(architecture);
      if (mode === 'solo') {
        const err = captureViolation(() => assertArchitectureActionAllowed(policy, 'dispatch'));
        expect(err.code).toBe('SOLO_MODE_ACTIVE');
        expect(resolveRoutingPlan(request, state, configs).decisionMeta.rejectedCode).toBe('SOLO_MODE_ACTIVE');
        counts.soloBlocked += 1;
        continue;
      }
      if (mode === 'boss') {
        expect(policy.dispatchOnly).toBe(true);
        expect(() => assertArchitectureActionAllowed(policy, 'dispatch')).not.toThrow();
        const err = captureViolation(() => assertArchitectureActionAllowed(policy, 'direct-implement'));
        expect(err.code).toBe('BOSS_IMPLEMENTATION_FORBIDDEN');
        const env = buildDispatchEnvelope(packet, { architectureState: architecture });
        expect(env.packet.tier).toBeUndefined();
        counts.bossDirectBlocked += 1;
        continue;
      }
      if (mode === 'custom' && !customRule.allowSubagents) {
        const err = captureViolation(() => assertArchitectureActionAllowed(policy, 'dispatch'));
        expect(err.code).toBe('ARCHITECTURE_MODE_BLOCKED');
        expect(resolveRoutingPlan(request, state, configs).decisionMeta.rejectedCode).toBe('ARCHITECTURE_MODE_BLOCKED');
        counts.customBlocked += 1;
        continue;
      }
      if (mode === 'custom') {
        expect(() => assertArchitectureActionAllowed(policy, 'dispatch')).not.toThrow();
        const plan = resolveRoutingPlan(request, state, configs);
        expect(plan.allowed).toBe(true);
        expect(plan.scope.tierId).toBe('tier_fast');
        const env = buildDispatchEnvelope(packet, { architectureState: architecture });
        expect(env.request.tier).toBe('tier_fast');
        expect(env.request.maxTurns).toBe(6);
        counts.customDerived += 1;
        continue;
      }
      expect(['demiurge', 'orchestrator']).toContain(mode);
      expect(() => assertArchitectureActionAllowed(policy, 'dispatch')).not.toThrow();
      expect(() => assertArchitectureActionAllowed(policy, 'dag')).not.toThrow();
      expect(resolveRoutingPlan(request, state, configs).allowed).toBe(true);
      counts.allowed += 1;
    }
    expect(counts).toEqual({ soloBlocked: 40, bossDirectBlocked: 40, customBlocked: 20, customDerived: 20, allowed: 80 });
  });
});
