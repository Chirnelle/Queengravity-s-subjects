import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_COST_REF,
  DEFAULT_WEIGHT_PROFILES,
  buildPlanCandidates,
  canonicalProviderId,
  rankCandidates,
  rankCandidatesWithBreakdown,
  type RoutingPlanRequest,
} from '../hub/routingPlan';
import { resolveGeminiTeamCandidate } from '../hub/geminiTeamPolicy';
import { buildOrchestratorWorkerSlots } from '../hub/orchestrator/adapters';
import { HubStateStore } from '../hub/stateStore';
import type {
  EligibleNode,
  HubState,
  ProviderConfig,
  ProviderModelSpec,
  RoutingConfigs,
} from '../hub/types';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

function model(overrides: Partial<ProviderModelSpec> = {}): ProviderModelSpec {
  return { id: 'model-a', context_window: 128000, ...overrides };
}

function provider(
  id: string,
  driver: ProviderConfig['driver'] = 'api_agent',
  overrides: Partial<ProviderConfig> = {},
): ProviderConfig {
  return {
    id,
    driver,
    quota_driver: driver === 'cli_subagent' ? 'local_ledger' : 'balance_api',
    models: [model()],
    ...overrides,
  };
}

type RoutingWithPaidFamily = HubState['routing'] & {
  paidFamilyOrder?: 'workbuddy_first' | 'api_first';
};
type StateOverrides = Omit<Partial<HubState>, 'routing'> & { routing?: RoutingWithPaidFamily };

function makeState(overrides: StateOverrides = {}): HubState {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-scoring-'));
  tempDirs.push(dir);
  const state = new HubStateStore({ dataDir: dir }).getState();
  state.providerPriority = { enabled: false, order: [] };
  state.cooldowns = {};
  state.disabledProviders = [];
  state.routing = {
    ...state.routing,
    allowAgentPickEngine: true,
    lockedTarget: 'auto',
    ...(overrides.routing ?? {}),
  } as HubState['routing'];
  const merged: StateOverrides = { ...overrides };
  delete merged.routing;
  return { ...state, ...merged };
}

function node(nodeKey: string, overrides: Partial<EligibleNode> = {}): EligibleNode {
  const providerConfig = overrides.provider ?? provider(overrides.canonicalProviderId ?? 'provider-a');
  const canonical = overrides.canonicalProviderId ?? canonicalProviderId(providerConfig.id);
  return {
    nodeKey,
    provider: providerConfig,
    model: overrides.model ?? model(),
    canonicalProviderId: canonical,
    bucket: overrides.bucket ?? 1,
    costFamily: overrides.costFamily ?? (canonical.startsWith('workbuddy') ? 'workbuddy' : 'api'),
    nativeCost: overrides.nativeCost ?? 0,
    chainIndex: overrides.chainIndex ?? 0,
    ...overrides,
  };
}

const keys = (entries: Array<{ nodeKey: string }>): string[] => entries.map((e) => e.nodeKey);

describe('weighted candidate scoring — golden pairwise', () => {
  it('Layer 0: pinned node beats cheaper, free, higher-priority nodes in every strategy', () => {
    const state = makeState({ providerPriority: { enabled: true, order: ['free-top', 'expensive'] } });
    const nodes = [
      node('free-top', { provider: provider('free-top'), bucket: 0, nativeCost: 0, chainIndex: 0 }),
      node('expensive', { provider: provider('expensive'), bucket: 2, nativeCost: 500, chainIndex: 1 }),
      node('pinned', { provider: provider('expensive'), bucket: 2, nativeCost: 999, chainIndex: 99, pinOrder: 0 }),
    ];
    for (const strategy of ['free_first', 'free_then_cheap', 'cheap_workhorse', 'single_target'] as const) {
      expect(keys(rankCandidates(nodes, strategy, state))[0]).toBe('pinned');
    }
  });

  it('high-priority expiring vs last-priority free differs by strategy weight profile', () => {
    const state = makeState({ providerPriority: { enabled: true, order: ['expiring-top', 'free-bottom'] } });
    const nodes = [
      node('free-bottom', { provider: provider('free-bottom'), bucket: 0, nativeCost: 0, chainIndex: 9 }),
      node('expiring-top', { provider: provider('expiring-top'), bucket: 1, nativeCost: 0, chainIndex: 1 }),
    ];
    expect(keys(rankCandidates(nodes, 'free_first', state))).toEqual(['free-bottom', 'expiring-top']);
    expect(keys(rankCandidates(nodes, 'free_then_cheap', state))).toEqual(['free-bottom', 'expiring-top']);
    expect(keys(rankCandidates(nodes, 'cheap_workhorse', state))).toEqual(['expiring-top', 'free-bottom']);
    expect(keys(rankCandidates(nodes, 'cheap_workhorse', state, { preferExpiring: false }))).toEqual(['free-bottom', 'expiring-top']);
  });

  it('paidFamilyPenalty only affects paid bucket and never lets paid outrank free', () => {
    const baseState = makeState({ providerPriority: { enabled: false, order: [] } });
    const paidNodes = [
      node('paid-api', { provider: provider('provider-a'), bucket: 2, costFamily: 'api', nativeCost: 5, chainIndex: 1 }),
      node('paid-wb', { provider: provider('provider-a'), bucket: 2, costFamily: 'workbuddy', nativeCost: 5, chainIndex: 2 }),
    ];
    expect(keys(rankCandidates(paidNodes, 'free_then_cheap', baseState))).toEqual(['paid-wb', 'paid-api']);
    const apiFirst = makeState({
      providerPriority: { enabled: false, order: [] },
      routing: { allowAgentPickEngine: true, lockedTarget: 'auto', paidFamilyOrder: 'api_first' },
    });
    expect(keys(rankCandidates(paidNodes, 'free_then_cheap', apiFirst))).toEqual(['paid-api', 'paid-wb']);

    const freeVsPaid = [
      node('free-low', { provider: provider('provider-a'), bucket: 0, nativeCost: 5, chainIndex: 5 }),
      node('paid-mismatch', { provider: provider('provider-a'), bucket: 2, costFamily: 'api', nativeCost: 0, chainIndex: 0 }),
    ];
    for (const strategy of ['free_first', 'free_then_cheap', 'cheap_workhorse'] as const) {
      expect(keys(rankCandidates(freeVsPaid, strategy, baseState))[0]).toBe('free-low');
    }
    const scored = rankCandidatesWithBreakdown(freeVsPaid, 'free_first', baseState);
    const freeBreak = scored.find((s) => s.candidate.nodeKey === 'free-low')!.breakdown;
    const paidBreak = scored.find((s) => s.candidate.nodeKey === 'paid-mismatch')!.breakdown;
    expect(freeBreak.features.paidFamilyPenalty.raw).toBe(0);
    expect(paidBreak.features.paidFamilyPenalty.raw).toBe(-1);
  });

  it('costScore uses fixed costRef scale and stays stable when extreme node is removed', () => {
    const state = makeState();
    const nodes = [
      node('mid', { provider: provider('p-mid'), bucket: 1, nativeCost: 1, chainIndex: 1 }),
      node('cheap', { provider: provider('p-cheap'), bucket: 1, nativeCost: 0.1, chainIndex: 2 }),
      node('extreme', { provider: provider('p-extreme'), bucket: 1, nativeCost: 1e12, chainIndex: 0 }),
    ];
    const full = rankCandidatesWithBreakdown(nodes, 'free_then_cheap', state);
    const without = rankCandidatesWithBreakdown(nodes.filter((n) => n.nodeKey !== 'extreme'), 'free_then_cheap', state);
    expect(DEFAULT_COST_REF).toBe(1);
    const midFull = full.find((s) => s.candidate.nodeKey === 'mid')!;
    const midWithout = without.find((s) => s.candidate.nodeKey === 'mid')!;
    const cheapWithout = without.find((s) => s.candidate.nodeKey === 'cheap')!;
    expect(midFull.breakdown.features.costScore.raw).toBeCloseTo(1 / (1 + Math.log1p(1)), 12);
    expect(midFull.breakdown.totalScore).toBeCloseTo(midWithout.breakdown.totalScore, 12);
    expect(cheapWithout.breakdown.features.costScore.raw).toBeCloseTo(1 / (1 + Math.log1p(0.1)), 12);
    expect(keys(without.map((s) => s.candidate))).toEqual(['cheap', 'mid']);
    expect(keys(full.filter((s) => s.candidate.nodeKey !== 'extreme').map((s) => s.candidate))).toEqual(['cheap', 'mid']);
  });

  it('breaks ties by chainIndex then nodeKey, with <=1e-6 score deltas treated as ties', () => {
    const state = makeState();
    const tied = [
      node('tie-late', { provider: provider('p-same'), bucket: 1, nativeCost: 1, chainIndex: 5 }),
      node('tie-early', { provider: provider('p-same'), bucket: 1, nativeCost: 1, chainIndex: 2 }),
      node('tie-a', { provider: provider('p-same'), bucket: 1, nativeCost: 1, chainIndex: 2 }),
    ];
    expect(keys(rankCandidates(tied, 'free_then_cheap', state))).toEqual(['tie-a', 'tie-early', 'tie-late']);

    const nearTie = [
      node('zero-cost', { provider: provider('p-same'), bucket: 1, nativeCost: 0, chainIndex: 9 }),
      node('tiny-cost', { provider: provider('p-same'), bucket: 1, nativeCost: 1e-9, chainIndex: 1 }),
    ];
    const scored = rankCandidatesWithBreakdown(nearTie, 'free_first', state);
    expect(Math.abs(scored[0].breakdown.totalScore - scored[1].breakdown.totalScore)).toBeLessThan(1e-6);
    expect(keys(scored.map((s) => s.candidate))).toEqual(['tiny-cost', 'zero-cost']);
  });

  it('geminiTeam policy converges on unified geminiTeam profile and honors preferFree=false', () => {
    const state = makeState();
    state.providerPriority = { enabled: true, order: ['paid-prov', 'middle-prov', 'free-prov'] };
    const providers: ProviderConfig[] = [
      {
        id: 'free-prov',
        label: 'Free',
        driver: 'api_agent',
        quota_driver: 'none',
        models: [{ id: 'gemini-2.5-flash', is_free: true }],
      },
      {
        id: 'paid-prov',
        label: 'Paid',
        driver: 'api_agent',
        quota_driver: 'none',
        models: [{ id: 'gemini-2.5-flash', price_per_1m_in: 0.15, price_per_1m_out: 0.6 }],
      },
    ];
    const preferFreeDefault = resolveGeminiTeamCandidate('flash', { state, providers });
    expect(preferFreeDefault).toMatchObject({ providerId: 'free-prov', modelId: 'gemini-2.5-flash', isFree: true });
    const preferPaid = resolveGeminiTeamCandidate('flash', { state, providers, preferFree: false });
    expect(preferPaid).toMatchObject({ providerId: 'paid-prov', modelId: 'gemini-2.5-flash', isFree: false });

    const geminiNodes = [
      node('free-prov:gemini-2.5-flash', {
        provider: providers[0],
        model: providers[0].models[0],
        bucket: 0,
        costFamily: 'api',
        nativeCost: 0,
        chainIndex: 0,
      }),
      node('paid-prov:gemini-2.5-flash', {
        provider: providers[1],
        model: providers[1].models[0],
        bucket: 2,
        costFamily: 'api',
        nativeCost: 0.75,
        chainIndex: 1,
      }),
    ];
    const scored = rankCandidatesWithBreakdown(geminiNodes, 'geminiTeam', state);
    expect(scored[0].breakdown.profileKey).toBe('geminiTeam');
    expect(scored[0].candidate.provider.id).toBe('free-prov');
    const scoredNoFree = rankCandidatesWithBreakdown(geminiNodes, 'geminiTeam', state, { weights: { isFree: 0 } });
    expect(scoredNoFree[0].candidate.provider.id).toBe('paid-prov');
  });

  it('orchestrator worker slots follow rankCandidates free_then_cheap profile order', () => {
    const now = 1_700_000_000_000;
    const providers: ProviderConfig[] = [
      provider('paid-prov', 'api_agent', {
        models: [model({ id: 'paid-model', price_per_1m_in: 10, price_per_1m_out: 10 })],
      }),
      provider('free-prov', 'api_agent', {
        models: [model({ id: 'free-model', is_free: true })],
      }),
    ];
    const state = makeState({
      providerPriority: { enabled: true, order: ['paid-prov', 'free-prov'] },
      architecture: { mode: 'orchestrator' } as unknown as HubState['architecture'],
    });
    const configs = {
      providers: { version: 1, providers },
      tiers: { version: 1, tiers: {} },
    } as unknown as RoutingConfigs;
    const request: RoutingPlanRequest = {
      channel: 'hub_mcp',
      tool: 'delegate_heavy_subagent',
      tier: 'free_then_cheap',
      estimatedTokens: 1000,
      visibleProviderIds: new Set(providers.map((p) => p.id)),
      now,
    };
    const built = buildPlanCandidates(request, state, configs);
    const expectedOrder = [...new Set(rankCandidates(built.candidates, 'free_then_cheap', state).map((c) => c.provider.id))];
    const store = {
      getState: () => state,
      getConfigs: () => configs,
      getVisibleProviders: () => providers.map((p) => ({ id: p.id, configured: true, driver: p.driver })),
    } as unknown as HubStateStore;
    const slots = buildOrchestratorWorkerSlots({ store, now });
    const slotOrder = [...new Set(slots.map((s) => s.providerId))];
    expect(slotOrder).toEqual(expectedOrder);
    expect(slotOrder).toEqual(['free-prov', 'paid-prov']);
    expect(slots[0].workerId.startsWith('w000-')).toBe(true);
  });

  it('emits normalized breakdown, fixed weight profiles, and soft API/CLI preferences', () => {
    expect(DEFAULT_WEIGHT_PROFILES).toMatchObject({
      free_first: { preferApi: 120, preferCli: 80, isFree: 100, isExpiring: 35, providerPriority: 20, costScore: 10, paidFamilyPenalty: 8 },
      free_then_cheap: { preferApi: 120, preferCli: 80, isFree: 65, isExpiring: 30, providerPriority: 30, costScore: 35, paidFamilyPenalty: 10 },
      cheap_workhorse: { preferApi: 120, preferCli: 80, isFree: 20, isExpiring: 60, providerPriority: 15, costScore: 30, paidFamilyPenalty: 8 },
      geminiTeam: { preferApi: 0, preferCli: 0, isFree: 50, isExpiring: 0, providerPriority: 30, costScore: 20, paidFamilyPenalty: 0 },
      single_target: { preferApi: 0, preferCli: 0, isFree: 0, isExpiring: 0, providerPriority: 100, costScore: 0, paidFamilyPenalty: 0 },
    });
    const state = makeState({
      providerPriority: { enabled: true, order: ['provider-a', 'provider-b', 'provider-c'] },
    });
    const apiNode = node('api-node', { provider: provider('provider-b'), bucket: 1, nativeCost: 4, chainIndex: 1 });
    const cliNode = node('cli-node', { provider: provider('provider-z', 'cli_subagent'), bucket: 0, nativeCost: 0, chainIndex: 2 });
    const apiScored = rankCandidatesWithBreakdown([apiNode], 'free_first', state)[0];
    const cliScored = rankCandidatesWithBreakdown([cliNode], 'free_first', state)[0];
    expect(apiScored.breakdown.profileKey).toBe('free_first');
    expect(cliScored.breakdown.profileKey).toBe('free_first');
    expect(apiScored.breakdown.features.isExpiring).toMatchObject({ raw: 1, weight: 35, contribution: 35 });
    expect(cliScored.breakdown.features.isFree).toMatchObject({ raw: 1, weight: 100, contribution: 100 });
    expect(apiScored.breakdown.features.providerPriority.raw).toBeCloseTo(2 / 3, 12);
    expect(apiScored.breakdown.features.preferApi.raw).toBe(0);
    expect(apiScored.breakdown.features.preferCli.raw).toBe(0);
    expect(cliScored.breakdown.features.preferApi.raw).toBe(0);

    const withWeb = rankCandidates([apiNode, cliNode], 'free_first', state, { webAccess: true });
    expect(withWeb[0].nodeKey).toBe('api-node');
    expect(withWeb[0].scoreBreakdown!.features.preferApi.raw).toBe(1);
    const withLocal = rankCandidates([apiNode, cliNode], 'free_first', state, { requiresLocalFiles: true });
    expect(withLocal[0].nodeKey).toBe('cli-node');
    expect(withLocal[0].scoreBreakdown!.features.preferCli.raw).toBe(1);
    const apiWithLocal = withLocal.find((n) => n.nodeKey === 'api-node')!;
    expect(apiWithLocal.scoreBreakdown!.features.preferCli.raw).toBe(0);
  });
});
