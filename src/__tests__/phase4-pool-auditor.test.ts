import { describe, expect, it } from 'vitest';
import type { HubState, ProviderConfig, ProviderModelSpec } from '../hub/types';
import type { FreeProviderBlueprint } from '../hub/freeProviderCatalog';
import { FREE_PROVIDER_BLUEPRINTS } from '../hub/freeProviderCatalog';
import {
  buildPoolCoverageReport,
  diffCuratedWhitelist,
  CHEAP_API_MAX_BLENDED_USD_PER_1M,
  MAX_RECOMMENDED_BLUEPRINTS,
} from '../hub/discovery/poolAuditor';

const NOW = Date.UTC(2026, 0, 15, 12, 0, 0);

function makeState(overrides: Partial<HubState> = {}): HubState {
  return {
    version: 1,
    updatedAt: new Date(NOW).toISOString(),
    routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
    deepseek: { selectedModel: '', thinkingLevel: 'off', balanceCny: null },
    workbuddy: {} as never,
    providerSettings: {},
    cooldowns: {},
    quotas: {},
    tasks: [],
    ui: { pinnedSlots: [] },
    ...overrides,
  } as HubState;
}

function provider(id: string, overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id,
    label: id,
    driver: 'api_agent',
    quota_driver: 'rate_limit',
    api_format: 'openai',
    models: [],
    ...overrides,
  };
}

function freeModel(id = 'free-model'): ProviderModelSpec {
  return { id, context_window: 128000, is_free: true };
}

function cheapModel(): ProviderModelSpec {
  // blended = 0.1 + 3 * 0.2 = 0.7 USD/1M (<= CHEAP_API_MAX_BLENDED_USD_PER_1M).
  return { id: 'cheap', context_window: 128000, is_free: false, price_per_1m_in: 0.1, price_per_1m_out: 0.2 };
}

function priceyModel(): ProviderModelSpec {
  return { id: 'pricey', context_window: 128000, is_free: false, price_per_1m_in: 50, price_per_1m_out: 50 };
}

function cliProvider(id: string, overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return provider(id, { driver: 'cli_subagent', quota_driver: 'oauth_credits', models: [freeModel()], ...overrides });
}

function blueprintDef(
  id: string,
  tierKind: FreeProviderBlueprint['tierKind'],
  noCardRequired: boolean,
  consoleUrl?: string,
): FreeProviderBlueprint {
  return {
    id,
    label: id,
    protocol: 'openai_compatible',
    apiFormat: 'openai',
    baseUrl: 'https://example.test/v1',
    defaultGroup: 'free-pool',
    tierKind,
    noCardRequired,
    defaultModels: [],
    ...(consoleUrl ? { authSpec: { kind: 'guided_console', consoleUrl, steps: [] } } : {}),
  };
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value as object)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

describe('buildPoolCoverageReport — counts', () => {
  it('classifies free API, CLI, and cheap API buckets and totals the pool', () => {
    const providers = [
      provider('groq_free', { models: [freeModel()] }),
      provider('cerebras_free', { models: [freeModel()] }),
      cliProvider('workbuddy-cn'),
      provider('paid_cheap', { models: [cheapModel()] }),
      provider('paid_pricey', { models: [priceyModel()] }),
    ];
    const report = buildPoolCoverageReport({
      providers,
      state: makeState(),
      blueprints: FREE_PROVIDER_BLUEPRINTS,
      now: NOW,
    });
    expect(report.counts).toEqual({
      totalConfigured: 5,
      enabled: 5,
      healthyFreeProviders: 2,
      healthyCliProviders: 1,
      healthyCheapApiProviders: 1,
      coolingDown: 0,
    });
    // healthy free + CLI = 3 -> adequate
    expect(report.resilienceLevel).toBe('adequate');
  });

  it('honors the cheap-API blended threshold boundary', () => {
    const boundary = provider('paid_boundary', {
      models: [
        {
          id: 'edge',
          context_window: 128000,
          is_free: false,
          price_per_1m_in: CHEAP_API_MAX_BLENDED_USD_PER_1M,
          price_per_1m_out: 0,
        },
      ],
    });
    const above = provider('paid_above', {
      models: [
        {
          id: 'over',
          context_window: 128000,
          is_free: false,
          price_per_1m_in: CHEAP_API_MAX_BLENDED_USD_PER_1M + 0.1,
          price_per_1m_out: 0,
        },
      ],
    });
    const report = buildPoolCoverageReport({
      providers: [boundary, above],
      state: makeState(),
      blueprints: FREE_PROVIDER_BLUEPRINTS,
      now: NOW,
    });
    expect(report.counts.healthyCheapApiProviders).toBe(1);
  });

  it('excludes disabled providers from enabled and from every healthy bucket', () => {
    const providers = [provider('groq_free', { models: [freeModel()] }), provider('cerebras_free', { models: [freeModel()] })];
    const report = buildPoolCoverageReport({
      providers,
      state: makeState({ disabledProviders: ['groq_free'] }),
      blueprints: FREE_PROVIDER_BLUEPRINTS,
      now: NOW,
    });
    expect(report.counts.totalConfigured).toBe(2);
    expect(report.counts.enabled).toBe(1);
    expect(report.counts.healthyFreeProviders).toBe(1);
    expect(report.resilienceLevel).toBe('fragile');
  });

  it('counts active cooldowns and keeps the cooled provider out of the healthy buckets', () => {
    const providers = [provider('groq_free', { models: [freeModel()] }), provider('cerebras_free', { models: [freeModel()] })];
    const report = buildPoolCoverageReport({
      providers,
      state: makeState({ cooldowns: { groq_free: { until: new Date(NOW + 600_000).toISOString(), reason: 'rate_limit' } } }),
      blueprints: FREE_PROVIDER_BLUEPRINTS,
      now: NOW,
    });
    expect(report.counts.enabled).toBe(2);
    expect(report.counts.coolingDown).toBe(1);
    expect(report.counts.healthyFreeProviders).toBe(1);
  });

  it('treats a temporarily unavailable provider as unhealthy but auto-recovers once recoverAt expires', () => {
    const availability = (recoverAt: string) => ({
      groq_free: {
        providerId: 'groq_free',
        status: 'unavailable',
        reason: 'rate_limited',
        detail: 'rate limited',
        actionHint: 'wait',
        since: new Date(NOW).toISOString(),
        recoverAt,
        nextProbeAt: new Date(NOW).toISOString(),
        failureCount: 1,
      },
    });
    const providers = [provider('groq_free', { models: [freeModel()] }), provider('cerebras_free', { models: [freeModel()] })];

    const blocked = buildPoolCoverageReport({
      providers,
      state: makeState({ providerAvailability: availability(new Date(NOW + 600_000).toISOString()) as never }),
      blueprints: FREE_PROVIDER_BLUEPRINTS,
      now: NOW,
    });
    expect(blocked.counts.healthyFreeProviders).toBe(1);
    expect(blocked.counts.coolingDown).toBe(0);

    const recovered = buildPoolCoverageReport({
      providers,
      state: makeState({ providerAvailability: availability(new Date(NOW - 600_000).toISOString()) as never }),
      blueprints: FREE_PROVIDER_BLUEPRINTS,
      now: NOW,
    });
    expect(recovered.counts.healthyFreeProviders).toBe(2);
  });
});

describe('buildPoolCoverageReport — resilienceLevel', () => {
  const freeProviders = (count: number): ProviderConfig[] =>
    Array.from({ length: count }, (_, index) => provider(`free_${index}`, { models: [freeModel()] }));

  const levelFor = (count: number): string =>
    buildPoolCoverageReport({
      providers: freeProviders(count),
      state: makeState(),
      blueprints: FREE_PROVIDER_BLUEPRINTS,
      now: NOW,
    }).resilienceLevel;

  it('is fragile below 2 healthy free + CLI nodes', () => {
    expect(levelFor(0)).toBe('fragile');
    expect(levelFor(1)).toBe('fragile');
  });

  it('is adequate for 2..3 nodes', () => {
    expect(levelFor(2)).toBe('adequate');
    expect(levelFor(3)).toBe('adequate');
  });

  it('is strong for 4 or more nodes', () => {
    expect(levelFor(4)).toBe('strong');
    expect(levelFor(7)).toBe('strong');
  });

  it('treats CLI providers as healthy nodes alongside free API providers', () => {
    const report = buildPoolCoverageReport({
      providers: [cliProvider('cli_a'), cliProvider('cli_b'), provider('free_a', { models: [freeModel()] })],
      state: makeState(),
      blueprints: FREE_PROVIDER_BLUEPRINTS,
      now: NOW,
    });
    expect(report.counts.healthyCliProviders).toBe(2);
    expect(report.counts.healthyFreeProviders).toBe(1);
    // 2 CLI + 1 free API = 3 healthy nodes -> adequate.
    expect(report.resilienceLevel).toBe('adequate');
  });
});

describe('buildPoolCoverageReport — gaps', () => {
  it('reports a missing free API backup and the single-provider risk', () => {
    const report = buildPoolCoverageReport({
      providers: [cliProvider('cli_only')],
      state: makeState(),
      blueprints: FREE_PROVIDER_BLUEPRINTS,
      now: NOW,
    });
    expect(report.gaps.some((gap) => /No healthy free API provider/.test(gap))).toBe(true);
    expect(report.gaps.some((gap) => /single healthy free\/CLI provider/.test(gap))).toBe(true);
  });

  it('reports an exhausted pool when no healthy free/CLI node exists', () => {
    const report = buildPoolCoverageReport({
      providers: [provider('paid_pricey', { models: [priceyModel()] })],
      state: makeState(),
      blueprints: FREE_PROVIDER_BLUEPRINTS,
      now: NOW,
    });
    expect(report.gaps.some((gap) => /free pool is exhausted/.test(gap))).toBe(true);
  });

  it('reports when every configured provider is disabled and cooling-down count', () => {
    const report = buildPoolCoverageReport({
      providers: [provider('groq_free', { models: [freeModel()] })],
      state: makeState({ disabledProviders: ['groq_free'] }),
      blueprints: FREE_PROVIDER_BLUEPRINTS,
      now: NOW,
    });
    expect(report.gaps.some((gap) => /No enabled provider/.test(gap))).toBe(true);

    const cooling = buildPoolCoverageReport({
      providers: [cliProvider('cli_a'), cliProvider('cli_b')],
      state: makeState({ cooldowns: { cli_a: { until: new Date(NOW + 60_000).toISOString(), reason: 'rate_limit' } } }),
      blueprints: FREE_PROVIDER_BLUEPRINTS,
      now: NOW,
    });
    expect(cooling.gaps.some((gap) => /cooling down/.test(gap))).toBe(true);
  });
});

describe('buildPoolCoverageReport — recommendedBlueprints', () => {
  it('excludes configured and disabled blueprints and returns a desensitized Top-5', () => {
    const report = buildPoolCoverageReport({
      providers: [provider('groq_free', { models: [freeModel()] })],
      state: makeState({ disabledProviders: ['openrouter_free'] }),
      blueprints: FREE_PROVIDER_BLUEPRINTS,
      now: NOW,
    });
    const ids = report.recommendedBlueprints.map((item) => item.id);
    expect(ids).not.toContain('groq_free');
    expect(ids).not.toContain('openrouter_free');
    expect(ids).toHaveLength(MAX_RECOMMENDED_BLUEPRINTS);

    for (const item of report.recommendedBlueprints) {
      expect(Object.keys(item).sort()).toEqual(['consoleUrl', 'id', 'label', 'noCardRequired', 'tierKind']);
    }
    // Every permanent-free no-card blueprint outranks periodic-free / paid tiers.
    expect(report.recommendedBlueprints[0]).toMatchObject({ tierKind: 'permanent_free', noCardRequired: true });
    expect(report.recommendedBlueprints[0].consoleUrl).toMatch(/^https?:\/\//);
  });

  it('resolves disabled entries through blueprint aliases', () => {
    const report = buildPoolCoverageReport({
      providers: [],
      state: makeState({ disabledProviders: ['google'] }),
      blueprints: FREE_PROVIDER_BLUEPRINTS,
      now: NOW,
    });
    expect(report.recommendedBlueprints.map((item) => item.id)).not.toContain('google_gemini');
  });

  it('orders 免卡永久免费 > 周期免费 > 高性价比', () => {
    const report = buildPoolCoverageReport({
      providers: [],
      state: makeState(),
      blueprints: [
        blueprintDef('ren', 'renewing_credits', true, 'https://ren.example'),
        blueprintDef('trial', 'trial_credits', true),
        blueprintDef('perm_card', 'permanent_free', false),
        blueprintDef('perm_nocard', 'permanent_free', true),
      ],
      now: NOW,
    });
    expect(report.recommendedBlueprints.map((item) => item.id)).toEqual(['perm_nocard', 'ren', 'perm_card', 'trial']);
    const byId = Object.fromEntries(report.recommendedBlueprints.map((item) => [item.id, item]));
    expect(byId.ren.consoleUrl).toBe('https://ren.example');
    expect(byId.trial.consoleUrl).toBe('');
  });

  it('does not mutate its inputs', () => {
    const providers = deepFreeze([provider('groq_free', { models: [freeModel()] })]);
    const state = deepFreeze(makeState());
    const blueprints = deepFreeze([...FREE_PROVIDER_BLUEPRINTS]);
    const before = blueprints.map((item) => item.id);
    const report = buildPoolCoverageReport({ providers, state, blueprints, now: NOW });
    expect(report.counts.totalConfigured).toBe(1);
    expect(blueprints.map((item) => item.id)).toEqual(before);
  });
});

describe('diffCuratedWhitelist', () => {
  it('adds new curated ids and flags stale entries without removing them', () => {
    const result = diffCuratedWhitelist(['a', 'b'], ['b', 'c']);
    expect(result.toAdd).toEqual(['c']);
    expect(result.toFlagSuspect).toEqual(['a']);
    expect(result.keptManual).toEqual([]);
    expect(result.nextWhitelist).toEqual(['a', 'b', 'c']);
  });

  it('never silently removes user-locked models and never flags them', () => {
    const result = diffCuratedWhitelist(['manual-model', 'stale-model'], [], {
      pinnedManualIds: ['manual-model'],
    });
    expect(result.keptManual).toEqual(['manual-model']);
    expect(result.toFlagSuspect).toEqual(['stale-model']);
    expect(result.toAdd).toEqual([]);
    expect(result.nextWhitelist).toEqual(['manual-model', 'stale-model']);
  });

  it('keeps a pinned manual id that is missing from the current whitelist', () => {
    const result = diffCuratedWhitelist(['kept'], ['fresh'], { pinnedManualIds: ['user-lock'] });
    expect(result.keptManual).toEqual([]);
    expect(result.toAdd).toEqual(['fresh']);
    expect(result.nextWhitelist).toEqual(['kept', 'fresh', 'user-lock']);
  });

  it('excludes failed ids from additions and surfaces them as suspects', () => {
    const addOnly = diffCuratedWhitelist([], ['m1', 'm2'], { failedIds: ['m2'] });
    expect(addOnly.toAdd).toEqual(['m1']);
    expect(addOnly.toFlagSuspect).toEqual([]);
    expect(addOnly.nextWhitelist).toEqual(['m1']);

    const alreadyListed = diffCuratedWhitelist(['m2'], ['m2'], { failedIds: ['m2'] });
    expect(alreadyListed.toAdd).toEqual([]);
    expect(alreadyListed.toFlagSuspect).toEqual(['m2']);
    expect(alreadyListed.nextWhitelist).toEqual(['m2']);
  });

  it('flags existing entries that are no longer curated', () => {
    const result = diffCuratedWhitelist(['legacy', 'current'], ['current', 'extra']);
    expect(result.toFlagSuspect).toEqual(['legacy']);
    expect(result.toAdd).toEqual(['extra']);
    expect(result.nextWhitelist).toEqual(['legacy', 'current', 'extra']);
  });

  it('dedupes case-insensitively and preserves first-seen casing', () => {
    const result = diffCuratedWhitelist(['Groq_Free'], ['groq_free', 'GROQ_FREE']);
    expect(result.toAdd).toEqual([]);
    expect(result.nextWhitelist).toEqual(['Groq_Free']);
  });

  it('tolerates null/undefined inputs and returns an empty additive diff', () => {
    const result = diffCuratedWhitelist(undefined, null);
    expect(result).toEqual({ toAdd: [], toFlagSuspect: [], keptManual: [], nextWhitelist: [] });
  });

  it('does not mutate its inputs', () => {
    const existing = deepFreeze(['a', 'b']);
    const curated = deepFreeze(['b', 'c']);
    const result = diffCuratedWhitelist(existing, curated, { pinnedManualIds: deepFreeze(['a']) });
    expect(result.nextWhitelist).toEqual(['a', 'b', 'c']);
    expect(existing).toEqual(['a', 'b']);
    expect(curated).toEqual(['b', 'c']);
  });
});
