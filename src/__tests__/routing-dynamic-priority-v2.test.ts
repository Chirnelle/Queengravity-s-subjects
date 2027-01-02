import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createDefaultTiersConfig } from '../hub/config';
import type { PolicyScoreResult } from '../hub/memory/types';
import { resolveQuotaTier } from '../hub/routing/quotaTierResolver';
import { computeProviderPrioritySnapshot, resolveRoutingPlan } from '../hub/routingPlan';
import type { EligibleNode, RoutingConfigs } from '../hub/routingPlan';
import { HubStateStore } from '../hub/stateStore';
import type {
  HubState,
  ProviderConfig,
  ProviderModelSpec,
  ProviderQuotaSnapshot,
  VisibleProviderSummary,
} from '../hub/types';
import { renderRoutingStrip } from '../hud/overviewPanel';
import { renderProviderList } from '../hud/providerCards';
import type { HubPublicSnapshot } from '../hud/types';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

const NOW = Date.parse('2027-01-02T12:00:00Z');

function makeModel(id: string, overrides: Partial<ProviderModelSpec> = {}): ProviderModelSpec {
  return {
    id,
    context_window: 128_000,
    price_per_1m_in: 0.27,
    price_per_1m_out: 1.1,
    is_free: false,
    ...overrides,
  };
}

function makeProvider(
  id: string,
  driver: ProviderConfig['driver'] = 'api_agent',
  overrides: Partial<ProviderConfig> = {},
): ProviderConfig {
  return {
    id,
    label: id,
    driver,
    quota_driver: driver === 'cli_subagent' ? 'local_ledger' : 'balance_api',
    models: [makeModel(`${id}-model`)],
    ...overrides,
  } as ProviderConfig;
}

function makeConfigs(providers: ProviderConfig[]): RoutingConfigs {
  return {
    providers: {
      schema_version: 1,
      providers,
    },
    tiers: createDefaultTiersConfig(),
  };
}

function makeState(overrides: Partial<HubState> = {}): HubState {
  return {
    schemaVersion: 1,
    routing: {
      allowAgentPickEngine: true,
      lockedTarget: 'auto',
    },
    disabledProviders: [],
    providerPriority: { enabled: false, order: [] },
    quotas: {},
    cooldowns: {},
    workbuddyModels: {},
    providerAvailability: {},
    ...overrides,
  } as unknown as HubState;
}

function makeFourTierFixture() {
  const paidDaily = makeProvider('paid-daily', 'api_agent', {
    label: 'Paid Daily',
    billing: { userBillingTag: 'paid_payg' },
  });
  const qoderGlobal = makeProvider('qoder-global', 'cli_subagent', {
    label: 'Qoder Global',
  });
  const opencodeGo = makeProvider('opencode-go', 'api_agent', {
    label: 'OpenCode Go',
    billing: { userBillingTag: 'paid_subscription' },
  });
  const deepseek = makeProvider('deepseek', 'api_agent', {
    label: 'DeepSeek',
    billing: { userBillingTag: 'paid_payg' },
  });

  const providers = [paidDaily, qoderGlobal, opencodeGo, deepseek];
  const quotas: Record<string, ProviderQuotaSnapshot> = {
    'paid-daily': {
      providerId: 'paid-daily',
      driver: 'balance_api',
      status: 'ok',
      source: 'api',
      dailyLimit: 100,
      remainingToday: 50,
    },
    'opencode-go': {
      providerId: 'opencode-go',
      driver: 'balance_api',
      status: 'ok',
      source: 'api',
      window5hRemainingPct: 85,
    },
  };
  return { providers, configs: makeConfigs(providers), quotas };
}

describe('Dynamic 4-tier quota priority, soft weighting, temporary boosts, and HUD sorting', () => {
  it('resolveQuotaTier classifies daily_allowance (free & paid), gifted CLI free_credits, paid_rolling (5h window), and paid_payg', () => {
    const paidDailyByQuota = resolveQuotaTier({
      provider: makeProvider('paid-daily', 'api_agent', {
        billing: { userBillingTag: 'paid_payg' },
      }),
      model: makeModel('paid-daily-m'),
      quota: {
        providerId: 'paid-daily',
        driver: 'balance_api',
        status: 'ok',
        source: 'api',
        dailyLimit: 50,
        remainingToday: 12,
      },
    });
    expect(paidDailyByQuota.quotaTier).toBe('daily_allowance');
    expect(paidDailyByQuota.baseScore).toBe(60);

    const paidDailyDeclared = resolveQuotaTier({
      provider: makeProvider('paid-declared', 'api_agent', {
        billing: { userBillingTag: 'paid_payg', hasDailyAllowance: true },
      }),
      model: makeModel('paid-declared-m'),
    });
    expect(paidDailyDeclared.quotaTier).toBe('daily_allowance');
    expect(paidDailyDeclared.baseScore).toBe(60);

    const opencodeRolling = resolveQuotaTier({
      provider: makeProvider('opencode-go', 'api_agent'),
      model: makeModel('deepseek-v4.1-flash'),
      quota: {
        providerId: 'opencode-go',
        driver: 'balance_api',
        status: 'ok',
        source: 'api',
        window5hRemainingPct: 85,
      },
    });
    expect(opencodeRolling.quotaTier).toBe('paid_rolling');
    expect(opencodeRolling.baseScore).toBe(18);
    expect(opencodeRolling.quotaTier).not.toBe('daily_allowance');

    for (const cliId of ['qoder-global', 'trae-global', 'workbuddy-cn']) {
      const cliGifted = resolveQuotaTier({
        provider: makeProvider(cliId, 'cli_subagent'),
        model: makeModel(`${cliId}-m`),
      });
      expect(cliGifted.quotaTier).toBe('free_credits');
      expect(cliGifted.baseScore).toBe(35);
    }

    const cliPaidOverride = resolveQuotaTier({
      provider: makeProvider('qoder-global', 'cli_subagent', {
        billing: { userBillingTag: 'paid_payg', creditOrigin: 'paid' },
      }),
      model: makeModel('qoder-m'),
    });
    expect(cliPaidOverride.quotaTier).toBe('paid_payg');
    expect(cliPaidOverride.baseScore).toBe(8);

    const fixedPayg = resolveQuotaTier({
      provider: makeProvider('deepseek', 'api_agent', {
        billing: { userBillingTag: 'paid_payg' },
      }),
      model: makeModel('deepseek-chat', { price_per_1m_in: 0.27, price_per_1m_out: 1.1 }),
    });
    expect(fixedPayg.quotaTier).toBe('paid_payg');
    expect(fixedPayg.baseScore).toBe(8);
  });

  it('Free First and Workhorse never block paid or unchained providers', () => {
    const { configs, quotas } = makeFourTierFixture();

    const freeFirstFallback = resolveRoutingPlan(
      { channel: 'hub_mcp', estimatedTokens: 1000, cliReady: true, now: NOW },
      makeState({
        routing: { allowAgentPickEngine: false, lockedTarget: 'free_first' },
        disabledProviders: ['paid-daily', 'qoder-global'],
        quotas,
      }),
      configs,
    );
    expect(freeFirstFallback.allowed).toBe(true);
    const freeFirstIds = freeFirstFallback.candidates.map((c) => c.provider.id);
    expect(freeFirstIds[0]).toBe('opencode-go');
    expect(freeFirstIds).toContain('deepseek');

    const workhorsePlan = resolveRoutingPlan(
      { channel: 'hub_mcp', estimatedTokens: 1000, cliReady: true, now: NOW },
      makeState({
        routing: { allowAgentPickEngine: false, lockedTarget: 'cheap_workhorse' },
        quotas,
      }),
      configs,
    );
    expect(workhorsePlan.allowed).toBe(true);
    const workhorseIds = workhorsePlan.candidates.map((c) => c.provider.id);
    expect(workhorseIds).toContain('opencode-go');
    expect(workhorseIds).toContain('qoder-global');
    expect(workhorseIds).toContain('paid-daily');
  });

  it('orders reliable daily_allowance > gifted CLI free_credits > paid_rolling > paid_payg, and demotes unreliable daily_allowance', () => {
    const { configs, quotas } = makeFourTierFixture();

    const healthyPlan = resolveRoutingPlan(
      { channel: 'hub_mcp', estimatedTokens: 1000, cliReady: true, now: NOW },
      makeState({ quotas }),
      configs,
    );
    expect(healthyPlan.allowed).toBe(true);
    expect(healthyPlan.candidates.map((c) => c.provider.id)).toEqual([
      'paid-daily',
      'qoder-global',
      'opencode-go',
      'deepseek',
    ]);

    const degradedScore: PolicyScoreResult = {
      weight: 0.1,
      propensity: 0.1,
      components: {
        quality: 0.05,
        reliability: 0.05,
        headroom: 0.5,
        cost: 0.5,
        latency: 0.5,
        explore: 0,
        circuitMultiplier: 0.65,
      },
    } as unknown as PolicyScoreResult;

    const degradedPlan = resolveRoutingPlan(
      {
        channel: 'hub_mcp',
        estimatedTokens: 1000,
        cliReady: true,
        now: NOW,
        memoryScorer: (node: EligibleNode) =>
          node.provider.id === 'paid-daily' ? degradedScore : null,
      },
      makeState({ quotas }),
      configs,
    );
    const degradedIds = degradedPlan.candidates.map((c) => c.provider.id);
    expect(degradedIds.indexOf('qoder-global')).toBeLessThan(degradedIds.indexOf('paid-daily'));
    expect(degradedIds.indexOf('opencode-go')).toBeLessThan(degradedIds.indexOf('paid-daily'));
  });

  it('Subagents Priority applies bounded weighting without locking priority across tiers', () => {
    const { configs, quotas } = makeFourTierFixture();

    const crossTierPlan = resolveRoutingPlan(
      { channel: 'hub_mcp', estimatedTokens: 1000, cliReady: true, now: NOW },
      makeState({
        quotas,
        providerPriority: {
          enabled: true,
          order: ['deepseek', 'opencode-go', 'qoder-global'],
        },
      }),
      configs,
    );
    const crossIds = crossTierPlan.candidates.map((c) => c.provider.id);
    expect(crossIds.indexOf('paid-daily')).toBeLessThan(crossIds.indexOf('deepseek'));
    expect(crossIds.indexOf('qoder-global')).toBeLessThan(crossIds.indexOf('deepseek'));

    const paygA = makeProvider('payg-a', 'api_agent', {
      billing: { userBillingTag: 'paid_payg' },
      models: [makeModel('shared-model')],
    });
    const paygB = makeProvider('payg-b', 'api_agent', {
      billing: { userBillingTag: 'paid_payg' },
      models: [makeModel('shared-model')],
    });
    const sameTierPlan = resolveRoutingPlan(
      { channel: 'hub_mcp', estimatedTokens: 1000, cliReady: true, now: NOW },
      makeState({
        providerPriority: {
          enabled: true,
          order: ['payg-b', 'payg-a'],
        },
      }),
      makeConfigs([paygA, paygB]),
    );
    expect(sameTierPlan.candidates.map((c) => c.provider.id)).toEqual(['payg-b', 'payg-a']);
  });

  it('HubStateStore.setTemporaryBoost temporarily promotes a provider and expires after TTL', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-temp-boost-'));
    tempDirs.push(dir);
    const store = new HubStateStore({ dataDir: dir, now: () => NOW });

    const boosts = store.setTemporaryBoost({
      providerId: 'opencode-go',
      level: 'max',
      reason: '用户临时要求优先用 opencode-go',
      ttlMs: 600_000,
      now: NOW,
    });
    expect(boosts).toHaveLength(1);
    expect(boosts[0].boost).toBe(75);

    const { configs, quotas } = makeFourTierFixture();
    const activePlan = resolveRoutingPlan(
      { channel: 'hub_mcp', estimatedTokens: 1000, cliReady: true, now: NOW + 1_000 },
      makeState({
        routing: {
          allowAgentPickEngine: true,
          lockedTarget: 'auto',
          temporaryBoosts: boosts,
        },
        quotas,
      }),
      configs,
    );
    expect(activePlan.candidates[0].provider.id).toBe('opencode-go');

    const expiredPlan = resolveRoutingPlan(
      { channel: 'hub_mcp', estimatedTokens: 1000, cliReady: true, now: NOW + 700_000 },
      makeState({
        routing: {
          allowAgentPickEngine: true,
          lockedTarget: 'auto',
          temporaryBoosts: boosts,
        },
        quotas,
      }),
      configs,
    );
    expect(expiredPlan.candidates[0].provider.id).toBe('paid-daily');

    expect(store.clearTemporaryBoost('opencode-go')).toEqual([]);
  });

  it('computeProviderPrioritySnapshot and HUD renderProviderList / renderRoutingStrip sort dynamically without misleading locks', () => {
    const { providers, configs, quotas } = makeFourTierFixture();
    const visibleProviders: VisibleProviderSummary[] = providers.map((p) => ({
      id: p.id,
      label: p.label ?? p.id,
      driver: p.driver,
      quota_driver: p.quota_driver,
      configured: true,
      models: p.models,
      thinkingKinds: 'none',
      hasApiKey: true,
      billing: p.billing,
    }));

    const priorityMap = computeProviderPrioritySnapshot(makeState({ quotas }), configs, {
      now: NOW,
      cliReady: true,
      visibleProviders,
    });

    expect(priorityMap.get('paid-daily')?.rank).toBe(1);
    expect(priorityMap.get('paid-daily')?.quotaTierLabel).toBe('每日限额');
    expect(priorityMap.get('qoder-global')?.rank).toBe(2);
    expect(priorityMap.get('qoder-global')?.quotaTierLabel).toBe('免费积分');
    expect(priorityMap.get('opencode-go')?.rank).toBe(3);
    expect(priorityMap.get('opencode-go')?.quotaTierLabel).toBe('滚动付费');
    expect(priorityMap.get('deepseek')?.rank).toBe(4);
    expect(priorityMap.get('deepseek')?.quotaTierLabel).toBe('按量付费');

    const boostedPriorityMap = computeProviderPrioritySnapshot(
      makeState({
        quotas,
        routing: {
          allowAgentPickEngine: true,
          lockedTarget: 'auto',
          temporaryBoosts: [
            {
              providerId: 'opencode-go',
              boost: 75,
              level: 'max',
              reason: '临时提权测试',
              createdAt: NOW,
              expiresAt: NOW + 600_000,
            },
          ],
        },
      }),
      configs,
      { now: NOW, cliReady: true, visibleProviders },
    );

    const reversedVisible = [...visibleProviders].reverse().map((p) => ({
      ...p,
      computedPriority: boostedPriorityMap.get(p.id),
    }));

    const snapshot = {
      schemaVersion: 1,
      cliReady: true,
      state: makeState({ quotas }),
      providers: reversedVisible,
      providerStats: {},
      activeSubagents: [],
    } as unknown as HubPublicSnapshot;

    const listHtml = renderProviderList({
      snapshot,
      now: NOW,
      selectedProviderId: 'overview',
      activeWorkbuddySourceId: 'workbuddy-cn',
    } as unknown as Parameters<typeof renderProviderList>[0]);

    expect(listHtml.indexOf('OpenCode Go')).toBeGreaterThan(-1);
    expect(listHtml.indexOf('Paid Daily')).toBeGreaterThan(-1);
    expect(listHtml.indexOf('DeepSeek')).toBeGreaterThan(-1);
    expect(listHtml.indexOf('OpenCode Go')).toBeLessThan(listHtml.indexOf('Paid Daily'));
    expect(listHtml.indexOf('Paid Daily')).toBeLessThan(listHtml.indexOf('DeepSeek'));
    expect(listHtml).toContain('#2 · 每日限额');
    expect(listHtml).toContain('⚡+75');

    const freeFirstStrip = renderRoutingStrip({
      ...snapshot,
      state: makeState({
        routing: { allowAgentPickEngine: false, lockedTarget: 'free_first' },
      }),
    } as unknown as HubPublicSnapshot);
    expect(freeFirstStrip).not.toContain('Locked: free_first');

    const workhorseStrip = renderRoutingStrip({
      ...snapshot,
      state: makeState({
        routing: { allowAgentPickEngine: false, lockedTarget: 'cheap_workhorse' },
      }),
    } as unknown as HubPublicSnapshot);
    expect(workhorseStrip).not.toContain('Locked: cheap_workhorse');

    const singleLockStrip = renderRoutingStrip({
      ...snapshot,
      state: makeState({
        routing: { allowAgentPickEngine: false, lockedTarget: 'workbuddy-intl' },
      }),
    } as unknown as HubPublicSnapshot);
    expect(singleLockStrip).toContain('Locked: workbuddy-intl');
  });
});
