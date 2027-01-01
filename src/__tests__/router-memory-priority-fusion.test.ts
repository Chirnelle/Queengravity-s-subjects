import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  computeMemoryFusionAdjustments,
  rankCandidatesWithBreakdown,
  type EligibleNode,
} from '../hub/routingPlan';
import { isProviderModelRealFree } from '../hub/memory/billingResolver';
import {
  rankFreeThenCheapCandidates,
  type RankCandidatesOptions,
} from '../hub/costRouter';
import { HubStateStore } from '../hub/stateStore';
import type {
  HubState,
  PolicyScoreComponents,
  PolicyScoreResult,
  ProviderConfig,
  ProviderModelSpec,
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

function makeState(overrides: Partial<HubState> = {}): HubState {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'router-memory-priority-'));
  tempDirs.push(dir);
  const state = new HubStateStore({ dataDir: dir }).getState();
  state.providerPriority = { enabled: false, order: [] };
  state.cooldowns = {};
  state.disabledProviders = [];
  state.routing = {
    ...state.routing,
    allowAgentPickEngine: true,
    lockedTarget: 'auto',
  } as HubState['routing'];
  return { ...state, ...overrides };
}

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
    category: 'api',
    models: [model()],
    ...overrides,
  };
}

function node(nodeKey: string, overrides: Partial<EligibleNode> = {}): EligibleNode {
  const p = overrides.provider ?? provider(overrides.canonicalProviderId ?? 'provider-a');
  const canonical = overrides.canonicalProviderId ?? p.id;
  return {
    nodeKey,
    provider: p,
    model: overrides.model ?? model(),
    canonicalProviderId: canonical,
    bucket: overrides.bucket ?? 1,
    costFamily: overrides.costFamily ?? (canonical.startsWith('workbuddy') ? 'workbuddy' : 'api'),
    nativeCost: overrides.nativeCost ?? 0,
    chainIndex: overrides.chainIndex ?? 0,
    ...overrides,
  };
}

function score(overrides: Partial<PolicyScoreComponents> = {}): PolicyScoreResult {
  return {
    weight: 1,
    propensity: 0.5,
    components: {
      quality: 0.9,
      reliability: 0.9,
      headroom: 0.85,
      cost: 0.05,
      latency: 0.85,
      explore: 0,
      circuitMultiplier: 1,
      ...overrides,
    },
  };
}

const healthyScore = (): PolicyScoreResult => score();

describe('legacy pricing alias resolution (billingResolver)', () => {
  it('treats an unclassified api provider with zero legacy catalog prices as real free', () => {
    const p = provider('legacy-free', 'api_agent', {
      billing: undefined,
      models: [],
    });
    const legacyModel = {
      id: 'free-model',
      context_window: 128000,
      input_cost_per_1m: 0,
      output_cost_per_1m: 0,
    } as unknown as ProviderModelSpec;
    expect(isProviderModelRealFree(p, legacyModel)).toBe(true);
  });

  it('still returns false when the same provider carries an explicit paid_payg user billing tag', () => {
    const p = provider('legacy-free-tagged', 'api_agent', {
      billing: { userBillingTag: 'paid_payg' },
      models: [],
    });
    const legacyModel = {
      id: 'free-model',
      context_window: 128000,
      input_cost_per_1m: 0,
      output_cost_per_1m: 0,
    } as unknown as ProviderModelSpec;
    expect(isProviderModelRealFree(p, legacyModel)).toBe(false);
  });
});

describe('computeMemoryFusionAdjustments — no cost double-counting', () => {
  it('produces identical memory contribution and capability score regardless of components.cost', () => {
    const cheapCost = score({ cost: 0.05 });
    const highCost = score({ cost: 1.0 });
    for (const providerPriorityEnabled of [false, true]) {
      const a = computeMemoryFusionAdjustments(cheapCost, { providerPriorityEnabled });
      const b = computeMemoryFusionAdjustments(highCost, { providerPriorityEnabled });
      expect(a.capabilityScore).toBe(b.capabilityScore);
      expect(a.memoryContribution).toBe(b.memoryContribution);
    }
  });
});

describe('providerPriority two-regime compatibility', () => {
  it('keeps healthy user-priority prov_a ahead of slightly better healthy prov_b', () => {
    const state = makeState({ providerPriority: { enabled: true, order: ['prov_a', 'prov_b'] } });
    const nodes = [
      node('prov_a:m', { provider: provider('prov_a'), bucket: 1, nativeCost: 1 }),
      node('prov_b:m', { provider: provider('prov_b'), bucket: 1, nativeCost: 1 }),
    ];
    const primaryLatency = 0.6;
    const secondaryLatency = 0.7;
    const fills = (q: number, r: number, h: number, l: number): PolicyScoreResult =>
      score({ quality: q, reliability: r, headroom: h, latency: l });
    const breakdown = rankCandidatesWithBreakdown(nodes, 'free_then_cheap', state, {
      memoryScorer: (n) =>
        n.provider.id === 'prov_a'
          ? fills(0.75, 0.9, 0.8, primaryLatency)
          : fills(0.88, 0.95, 0.85, secondaryLatency),
    });
    expect(breakdown.map((entry) => entry.candidate.provider.id)).toEqual(['prov_a', 'prov_b']);
  });

  it('lets prov_b overtake when prov_a degrades severely', () => {
    const state = makeState({ providerPriority: { enabled: true, order: ['prov_a', 'prov_b'] } });
    const nodes = [
      node('prov_a:m', { provider: provider('prov_a'), bucket: 1, nativeCost: 1 }),
      node('prov_b:m', { provider: provider('prov_b'), bucket: 1, nativeCost: 1 }),
    ];
    const breakdown = rankCandidatesWithBreakdown(nodes, 'free_then_cheap', state, {
      memoryScorer: (n) =>
        n.provider.id === 'prov_a'
          ? score({ quality: 0.25, reliability: 0.4, headroom: 0.3, latency: 0.2 })
          : healthyScore(),
    });
    expect(breakdown.map((entry) => entry.candidate.provider.id)).toEqual(['prov_b', 'prov_a']);
  });
});

describe('hard L2 circuit breaker override', () => {
  it('forces an OPEN free API candidate behind healthy paid API and CLI while keeping it in the fallback tail', () => {
    const state = makeState({
      providerPriority: { enabled: true, order: ['free-api', 'paid-api', 'cli'] },
    });
    const nodes = [
      node('free-api:m', {
        provider: provider('free-api'),
        bucket: 0,
        nativeCost: 0,
        chainIndex: 0,
      }),
      node('paid-api:m', {
        provider: provider('paid-api'),
        bucket: 2,
        nativeCost: 5,
        chainIndex: 1,
      }),
      node('cli:m', {
        provider: provider('cli', 'cli_subagent'),
        bucket: 1,
        nativeCost: 1,
        chainIndex: 2,
      }),
    ];
    const scored = rankCandidatesWithBreakdown(nodes, 'free_then_cheap', state, {
      webAccess: true,
      requiresLocalFiles: true,
      memoryScorer: (n) =>
        n.provider.id === 'free-api' ? score({ circuitMultiplier: 0.1 }) : healthyScore(),
    });
    const free = scored.find((s) => s.candidate.provider.id === 'free-api')!;
    expect(free.breakdown.features.routerMemoryCircuit.contribution).toBe(-260);
    expect(scored[0].candidate.provider.id).not.toBe('free-api');
    expect(scored[scored.length - 1].candidate.provider.id).toBe('free-api');
  });

  it('applies -45 when the circuit is HALF_OPEN (multiplier 0.65)', () => {
    const state = makeState();
    const nodes = [node('half-open:m', { provider: provider('half-open'), bucket: 2, nativeCost: 1 })];
    const scored = rankCandidatesWithBreakdown(nodes, 'free_then_cheap', state, {
      memoryScorer: () => score({ circuitMultiplier: 0.65 }),
    });
    expect(scored[0].breakdown.features.routerMemoryCircuit.contribution).toBe(-45);
  });
});

describe('imminent context overflow headroom risk steering', () => {
  it('penalizes headroom 0.0 by -140 and ranks the large-window paid candidate ahead', () => {
    const state = makeState();
    const nodes = [
      node('small-free:m', {
        provider: provider('small-free'),
        bucket: 0,
        nativeCost: 0,
        chainIndex: 0,
      }),
      node('large-paid:m', {
        provider: provider('large-paid'),
        bucket: 2,
        nativeCost: 1,
        chainIndex: 1,
      }),
    ];
    const scored = rankCandidatesWithBreakdown(nodes, 'free_then_cheap', state, {
      webAccess: true,
      memoryScorer: (n) =>
        n.provider.id === 'small-free'
          ? score({ headroom: 0 })
          : score({ headroom: 0.85 }),
    });
    const small = scored.find((s) => s.candidate.provider.id === 'small-free')!;
    expect(small.breakdown.features.routerMemoryHeadroomRisk.contribution).toBe(-140);
    expect(scored[0].candidate.provider.id).toBe('large-paid');
  });
});

describe('rankFreeThenCheapCandidates memoryScorer forwarding', () => {
  it('ranks healthy candidate B ahead of A when the forwarded scorer marks A circuit OPEN', () => {
    const state = makeState();
    const provA = provider('prov_a', 'api_agent', {
      category: 'api',
      models: [model({ id: 'm-a', price_per_1m_in: 0, price_per_1m_out: 0 })],
    });
    const provB = provider('prov_b', 'api_agent', {
      category: 'api',
      models: [model({ id: 'm-b', price_per_1m_in: 0, price_per_1m_out: 0 })],
    });
    const configs = {
      version: 1,
      providers: { version: 1, providers: [provA, provB] },
      tiers: { version: 1, tiers: {} },
    } as unknown as RankCandidatesOptions['configs'];
    const ranked = rankFreeThenCheapCandidates({
      state,
      configs,
      visibleProviderIds: new Set(['prov_a', 'prov_b']),
      estimatedTokens: 1000,
      memoryScorer: (n) =>
        n.provider.id === 'prov_a' ? score({ circuitMultiplier: 0.1 }) : healthyScore(),
    });
    expect(ranked.length).toBeGreaterThanOrEqual(2);
    expect(ranked[0].provider.id).toBe('prov_b');
  });
});
