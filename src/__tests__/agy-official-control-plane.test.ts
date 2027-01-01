import { describe, expect, it } from 'vitest';
import { createDefaultProvidersConfig, createDefaultTiersConfig } from '../hub/config';
import { resolveRoutingPlan } from '../hub/routingPlan';
import {
  AgyOfficialCatalog,
  AGY_OFFICIAL_PROVIDER_ID,
  assertNotAgyOfficialPoolTarget,
  resolveHighEndOfficialModel,
} from '../hub/agyOfficialCatalog';
import { LoopDeadlockDetector } from '../hub/loopDeadlockDetector';
import {
  validateAndCompileEscalationBrief,
  type EscalationBriefV1,
} from '../hub/agyOfficialBrief';
import { AgyOfficialCoordinator } from '../hub/agyOfficialCoordinator';
import { renderAgyOfficialCard } from '../hud/providerCards';
import type { HubState } from '../hub/types';

function sampleBrief(overrides: Partial<EscalationBriefV1> = {}): EscalationBriefV1 {
  return {
    goal: 'Fix intermittent race condition in cache invalidation.',
    acceptanceCriteria: ['vitest cache.test.ts passes consistently'],
    attempts: [
      {
        worker: 'workbuddy-cn',
        hypothesis: 'Add mutex around write',
        actionSummary: 'Wrapped set() with queue',
        verifyErrorSummary: 'AssertionError: stale value returned on concurrent read',
      },
      {
        worker: 'qoder-global',
        hypothesis: 'Invalidate before write',
        actionSummary: 'Deleted key prior to async write',
        verifyErrorSummary: 'AssertionError: stale value returned on concurrent read',
      },
    ],
    exactError: 'AssertionError: stale value returned on concurrent read at src/cache.ts:42:11',
    minimalSnippets: [
      {
        path: 'src/cache.ts',
        lineRange: '35-48',
        code: 'export async function getOrLoad(k: string) {\n  return store.get(k);\n}',
      },
    ],
    question: 'Why does concurrent read still observe stale data after delete-before-write?',
    ...overrides,
  };
}

describe('Agy Official provider registration & routing isolation (Phase 2)', () => {
  it('registers agy_official disabled by default and escalation_only', () => {
    const cfg = createDefaultProvidersConfig();
    const agy = cfg.providers.find((p) => p.id === AGY_OFFICIAL_PROVIDER_ID);
    expect(agy).toBeDefined();
    expect(agy?.label).toBe('Agy Official');
    expect(agy?.driver).toBe('agy_official_native');
    expect(agy?.enabled).toBe(false);
    expect(agy?.escalation_only).toBe(true);
    expect(agy?.models).toEqual([]);
  });

  it('never includes agy_official in automatic routing plans', () => {
    const providers = createDefaultProvidersConfig();
    const tiers = createDefaultTiersConfig();
    const agy = providers.providers.find((p) => p.id === AGY_OFFICIAL_PROVIDER_ID)!;
    agy.models = [{ id: 'dynamic-flagship-pro', context_window: 1_000_000 }];
    const state = {
      disabledProviders: [],
      cooldowns: {},
      routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
    } as unknown as HubState;

    const plan = resolveRoutingPlan(
      { channel: 'hub_mcp', engine: 'auto', estimatedTokens: 1000, cliReady: true },
      state,
      { providers, tiers },
    );
    expect(plan.candidates.some((c) => c.provider.id === AGY_OFFICIAL_PROVIDER_ID)).toBe(false);
  });

  it('throws compliance error if agy_official targets Google Pool failover', () => {
    expect(() => assertNotAgyOfficialPoolTarget('agy_official')).toThrow('COMPLIANCE_VIOLATION');
    expect(() => assertNotAgyOfficialPoolTarget('google_gemini')).not.toThrow();
  });
});

describe('Dynamic official model catalog (zero hardcoded codenames)', () => {
  it('dynamically ranks discovered models and gracefully falls back when pinned model is renamed', async () => {
    let batch = [
      { slug: 'future-fast-lite', tier: 'flash_lite' as const },
      { slug: 'future-alpha-pro', tier: 'pro' as const, displayName: 'Alpha Pro' },
      { slug: 'future-mid-flash', tier: 'flash' as const },
    ];
    const catalog = new AgyOfficialCatalog({
      discoverFn: async () => ({ available: true, models: batch }),
    });

    const first = await catalog.resolveHighEndModel({ mode: 'auto_highest' });
    expect(first.ok).toBe(true);
    expect(first.modelSlug).toBe('future-alpha-pro');

    // Simulate official update renaming models completely
    batch = [
      { slug: 'nextgen-flash-v9', tier: 'flash' as const },
      { slug: 'nextgen-omega-ultra-reasoning', displayName: 'Omega Ultra' },
    ];
    await catalog.refresh({ force: true });
    const pinnedGone = await catalog.resolveHighEndModel({
      mode: 'pinned',
      pinnedModelSlug: 'future-alpha-pro',
    });
    expect(pinnedGone.ok).toBe(true);
    expect(pinnedGone.modelSlug).toBe('nextgen-omega-ultra-reasoning');
    expect(pinnedGone.fallbackNotice).toContain('no longer in the discovered catalog');
  });

  it('fails closed when no official models are discovered', () => {
    const res = resolveHighEndOfficialModel(null);
    expect(res.ok).toBe(false);
    expect(res.code).toBe('AGY_OFFICIAL_MODEL_UNRESOLVED');
  });
});

describe('LoopDeadlockDetector & AgyOfficialCoordinator dual-condition gates (Phase 3 & 4)', () => {
  it('ignores 429/timeout/env failures and detects genuine faithful loop deadlocks', () => {
    const detector = new LoopDeadlockDetector();
    detector.recordAttempt({
      attemptId: 'env-1',
      sessionId: 's1',
      worker: 'groq_free',
      deliveredFaithfully: true,
      errorCodeOrReason: 'HTTP 429 rate_limit',
      verifyErrorText: 'same error',
    });
    detector.recordAttempt({
      attemptId: 'env-2',
      sessionId: 's1',
      worker: 'groq_free',
      deliveredFaithfully: true,
      errorCodeOrReason: 'NETWORK_TIMEOUT',
      verifyErrorText: 'same error',
    });
    expect(detector.evaluate('s1').stuck).toBe(false);

    detector.recordAttempt({
      attemptId: 'f1',
      sessionId: 's1',
      worker: 'workbuddy-cn',
      deliveredFaithfully: true,
      verifyErrorText: 'TypeError: cannot read property x at src/a.ts:10:4',
    });
    detector.recordAttempt({
      attemptId: 'f2',
      sessionId: 's1',
      worker: 'qoder-global',
      deliveredFaithfully: true,
      verifyErrorText: 'TypeError: cannot read property x at src/a.ts:28:9',
    });
    const evalRes = detector.evaluate('s1');
    expect(evalRes.stuck).toBe(true);
    expect(evalRes.reasonCode).toBe('LOOP_REPEATED_ERROR');
    expect(evalRes.evidenceAttemptIds).toEqual(['f1', 'f2']);
  });

  it('detects A -> B -> A diff oscillation across faithful attempts', () => {
    const detector = new LoopDeadlockDetector();
    detector.recordAttempt({ attemptId: 'a1', sessionId: 's2', worker: 'w1', deliveredFaithfully: true, diffHash: 'hashA' });
    detector.recordAttempt({ attemptId: 'a2', sessionId: 's2', worker: 'w2', deliveredFaithfully: true, diffHash: 'hashB' });
    detector.recordAttempt({ attemptId: 'a3', sessionId: 's2', worker: 'w1', deliveredFaithfully: true, diffHash: 'hashA' });
    const res = detector.evaluate('s2');
    expect(res.stuck).toBe(true);
    expect(res.reasonCode).toBe('LOOP_OSCILLATING_DIFF');
  });

  it('blocks loop_deadlock while default-disabled, allows single-use verbal auth without enabling globally, and enforces concurrency=1 + cooldown', async () => {
    let clock = 1_700_000_000_000;
    const catalog = new AgyOfficialCatalog({
      discoverFn: async () => ({
        available: true,
        models: [{ slug: 'official-high-v2', tier: 'pro' }],
      }),
      now: () => clock,
    });
    const deadlock = new LoopDeadlockDetector();
    const coordinator = new AgyOfficialCoordinator({
      catalog,
      deadlock,
      now: () => clock,
    });

    expect(coordinator.getSettings().enabled).toBe(false);

    // 1. Default disabled blocks loop_deadlock
    const blocked = await coordinator.requestAdvisoryTicket({
      sessionId: 'sess-1',
      trigger: 'loop_deadlock',
      brief: sampleBrief(),
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.code).toBe('AGY_OFFICIAL_DISABLED_NEED_CONFIRM');

    // 2. Explicit user verbal authorization works even while globally disabled
    const verbal = await coordinator.requestAdvisoryTicket({
      sessionId: 'sess-1',
      trigger: 'user_verbal_auth',
      userAuthorizationQuote: '允许本次调用高端官方模型排查',
      brief: sampleBrief(),
    });
    expect(verbal.ok).toBe(true);
    expect(verbal.ticket?.resolvedModel).toBe('official-high-v2');
    expect(coordinator.getSettings().enabled).toBe(false);

    // 3. Hard concurrency = 1 blocks a second simultaneous request
    const busy = await coordinator.requestAdvisoryTicket({
      sessionId: 'sess-1',
      trigger: 'user_verbal_auth',
      userAuthorizationQuote: '再来一次',
      brief: sampleBrief(),
    });
    expect(busy.ok).toBe(false);
    expect(busy.code).toBe('AGY_OFFICIAL_CONCURRENCY_BUSY');

    // 4. Settle with 429 consumes grant, keeps disabled, and enters cooldown
    const settled = coordinator.settleTicket(verbal.ticket!.ticketId, {
      status: 'failed',
      rateLimitedOrForbidden: true,
      error: 'HTTP 429',
    });
    expect(settled.ok).toBe(true);
    expect(coordinator.getStatusSnapshot().activeGrant).toBeNull();
    expect(coordinator.getSettings().enabled).toBe(false);

    const cooled = await coordinator.requestAdvisoryTicket({
      sessionId: 'sess-1',
      trigger: 'user_verbal_auth',
      userAuthorizationQuote: '继续',
      brief: sampleBrief(),
    });
    expect(cooled.ok).toBe(false);
    expect(cooled.code).toBe('AGY_OFFICIAL_COOLDOWN');
  });

  it('rejects oversized EscalationBriefV1 payloads (>3,000 tokens) and redacts secrets', () => {
    const huge = sampleBrief({
      exactError: 'error line '.repeat(4000),
    });
    const rejected = validateAndCompileEscalationBrief(huge, { ticketId: 'agyo_test1' });
    expect(rejected.ok).toBe(false);
    expect(rejected.status).toBe(422);
    expect(rejected.code).toBe('ESCALATION_BRIEF_TOO_LARGE');

    const withSecret = sampleBrief({
      exactError: 'Authorization: Bearer sk-1234567890abcdefghijklmnop failed',
    });
    const ok = validateAndCompileEscalationBrief(withSecret, { ticketId: 'agyo_test2' });
    expect(ok.ok).toBe(true);
    expect(ok.compiledPrompt).not.toContain('sk-1234567890abcdefghijklmnop');
    expect(ok.compiledPrompt).toContain('[AGY_OFFICIAL_TICKET:agyo_test2]');
  });

  it('renders the HUD Agy Official card in default disabled state', () => {
    const html = renderAgyOfficialCard({
      selectedProviderId: 'agy_official',
      now: Date.now(),
      snapshot: {
        providers: [
          {
            id: 'agy_official',
            label: 'Agy Official',
            driver: 'agy_official_native',
            quota_driver: 'agy_official_ledger',
            configured: false,
            models: [],
          },
        ],
        state: {},
      },
    } as never);
    expect(html).toContain('Agy Official');
    expect(html).toContain('Disabled · Saving Quota');
    expect(html).toContain('Auto Highest Official Model (Dynamic)');
    expect(html).toContain('Emergency Stop');
  });
});
