import { describe, expect, it } from 'vitest';
import type { CooldownEntry, ProviderQuotaSnapshot } from '../hub/types';
import type { NodeCircuitBreakerSnapshot } from '../hub/state/circuitBreaker';
import { AdaptiveRateLimiter } from '../hub/quota/rateLimit';
import {
  MAX_ALERT_LABEL_LENGTH,
  MAX_P95_LATENCY_MS,
  MIN_RECENT_SUCCESS_RATE,
  QUOTA_CRITICAL_USED_FRACTION,
  QUOTA_WARN_USED_FRACTION,
  READINESS_SEVERITY_RANK,
  evaluateReadinessAlerts,
} from '../hub/observability/readinessAlerts';

// Fixed clock: 18:00 UTC leaves exactly 6h before the next UTC midnight reset.
const NOW = Date.UTC(2026, 0, 15, 18, 0, 0);

function quota(overrides: Partial<ProviderQuotaSnapshot> = {}): ProviderQuotaSnapshot {
  return {
    providerId: 'alpha',
    driver: 'api_agent',
    status: 'ok',
    source: 'test',
    updatedAt: new Date(NOW).toISOString(),
    ...overrides,
  };
}

function cooldown(untilMs: number, reason = 'rate_limit', retryAfterSec?: number): CooldownEntry {
  return {
    until: new Date(untilMs).toISOString(),
    reason,
    ...(retryAfterSec === undefined ? {} : { retryAfterSec }),
  };
}

function circuitSnapshot(overrides: Partial<NodeCircuitBreakerSnapshot> = {}): NodeCircuitBreakerSnapshot {
  return { tracked: 0, closed: 0, open: 0, halfOpen: 0, incidentMode: false, entries: [], ...overrides };
}

function ids(result: { alerts: Array<{ id: string }> }): string[] {
  return result.alerts.map((alert) => alert.id);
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

describe('evaluateReadinessAlerts — baseline', () => {
  it('reports a healthy hub when nothing is tracked', () => {
    const result = evaluateReadinessAlerts({ now: NOW });
    expect(result.alerts).toEqual([]);
    expect(result.summary).toEqual({
      overallStatus: 'healthy',
      criticalCount: 0,
      warnCount: 0,
      infoCount: 0,
      openCircuits: 0,
      incidentMode: false,
    });
  });

  it('tolerates a missing input object entirely', () => {
    expect(evaluateReadinessAlerts().summary.overallStatus).toBe('healthy');
  });
});

describe('quota water level', () => {
  it('stays silent below the warn threshold', () => {
    const result = evaluateReadinessAlerts({
      state: { quotas: { alpha: quota({ window5hRemainingPct: 21 }) } },
      now: NOW,
    });
    expect(ids(result)).toEqual([]);
    expect(result.summary.overallStatus).toBe('healthy');
  });

  it('warns at exactly 80% used and stays a warning just below 95%', () => {
    const atWarn = evaluateReadinessAlerts({
      state: { quotas: { alpha: quota({ window5hRemainingFraction: 1 - QUOTA_WARN_USED_FRACTION }) } },
      now: NOW,
    });
    expect(ids(atWarn)).toEqual(['quota:alpha:warn']);
    expect(atWarn.alerts[0].severity).toBe('warn');
    expect(atWarn.alerts[0].category).toBe('quota');
    expect(atWarn.alerts[0].providerId).toBe('alpha');
    expect(atWarn.summary.overallStatus).toBe('degraded');

    const almostCritical = evaluateReadinessAlerts({
      state: { quotas: { alpha: quota({ window5hRemainingFraction: 0.051 }) } },
      now: NOW,
    });
    expect(ids(almostCritical)).toEqual(['quota:alpha:warn']);
  });

  it('escalates to critical at exactly 95% used', () => {
    const result = evaluateReadinessAlerts({
      state: { quotas: { alpha: quota({ window5hRemainingFraction: 1 - QUOTA_CRITICAL_USED_FRACTION }) } },
      now: NOW,
    });
    expect(ids(result)).toEqual(['quota:alpha:critical']);
    expect(result.alerts[0].severity).toBe('critical');
    expect(result.summary.criticalCount).toBe(1);
    expect(result.summary.overallStatus).toBe('critical');
  });

  it('treats a zero balance, a zero daily remainder and a cooldown status as exhausted', () => {
    const zeroBalance = evaluateReadinessAlerts({
      state: { quotas: { alpha: quota({ balance: 0 }) } },
      now: NOW,
    });
    expect(ids(zeroBalance)).toEqual(['quota:alpha:exhausted']);
    expect(zeroBalance.alerts[0].detail).toContain('zero balance');

    const zeroDaily = evaluateReadinessAlerts({
      state: { quotas: { alpha: quota({ remainingToday: 0, dailyLimit: 100 }) } },
      now: NOW,
    });
    expect(ids(zeroDaily)).toEqual(['quota:alpha:exhausted']);

    const cooled = evaluateReadinessAlerts({
      state: { quotas: { alpha: quota({ status: 'cooldown' }) } },
      now: NOW,
    });
    expect(ids(cooled)).toEqual(['quota:alpha:exhausted']);
    expect(cooled.alerts[0].severity).toBe('critical');
  });

  it('derives the water level from the free-quota block when no window is exposed', () => {
    const result = evaluateReadinessAlerts({
      state: {
        quotas: {
          alpha: quota({ freeQuota: { remainingPercent: 4, source: 'server_exact' } }),
        },
      },
      now: NOW,
    });
    expect(ids(result)).toEqual(['quota:alpha:critical']);
  });

  it('ignores providers the user disabled on purpose', () => {
    const result = evaluateReadinessAlerts({
      state: {
        quotas: { alpha: quota({ balance: 0 }) },
        disabledProviders: ['ALPHA'],
      },
      providerTelemetry: { alpha: { runTokens: 0, tokensPerSec: 0, activeCount: 0, recentSuccessRate: 0.1 } },
      now: NOW,
    });
    expect(ids(result)).toEqual([]);
    expect(result.summary.overallStatus).toBe('healthy');
  });
});

describe('expiring free / rolling quota', () => {
  it('emits an info hint when free quota is close to its reset', () => {
    const result = evaluateReadinessAlerts({
      state: { quotas: { alpha: quota({ remainingToday: 40, dailyLimit: 100 }) } },
      now: NOW,
    });
    expect(ids(result)).toEqual(['expiring_free:alpha']);
    const alert = result.alerts[0];
    expect(alert.severity).toBe('info');
    expect(alert.category).toBe('expiring_free');
    expect(alert.providerId).toBe('alpha');
    expect(alert.retryAfterMs).toBe(6 * 60 * 60 * 1000);
    expect(alert.detail).toContain('40%');
    expect(result.summary).toMatchObject({ overallStatus: 'healthy', infoCount: 1, warnCount: 0 });
  });

  it('stays silent when the reset is far away', () => {
    const earlyUtc = Date.UTC(2026, 0, 15, 0, 30, 0);
    const result = evaluateReadinessAlerts({
      state: { quotas: { alpha: quota({ remainingToday: 90, dailyLimit: 100 }) } },
      now: earlyUtc,
    });
    expect(result.alerts).toEqual([]);
  });

  it('never suggests burning quota that is already exhausted', () => {
    const result = evaluateReadinessAlerts({
      state: { quotas: { alpha: quota({ remainingToday: 0, dailyLimit: 100 }) } },
      now: NOW,
    });
    expect(ids(result)).toEqual(['quota:alpha:exhausted']);
    expect(result.summary.infoCount).toBe(0);
  });
});

describe('cooldown ledger / rate limits', () => {
  it('warns about an active provider cooldown with its remaining wait', () => {
    const result = evaluateReadinessAlerts({
      state: { cooldowns: { 'alpha:*': cooldown(NOW + 60_000, 'rate_limit', 60) } },
      now: NOW,
    });
    expect(ids(result)).toEqual(['rate_limit:alpha']);
    const alert = result.alerts[0];
    expect(alert.severity).toBe('warn');
    expect(alert.category).toBe('rate_limit');
    expect(alert.providerId).toBe('alpha');
    expect(alert.retryAfterMs).toBe(60_000);
    expect(alert.suggestedAction.length).toBeGreaterThan(0);
  });

  it('ignores expired cooldowns', () => {
    const result = evaluateReadinessAlerts({
      state: { cooldowns: { 'alpha:*': cooldown(NOW - 1_000, 'rate_limit') } },
      now: NOW,
    });
    expect(result.alerts).toEqual([]);
  });

  it('collapses per-model cooldowns into one provider alert keeping the longest wait', () => {
    const result = evaluateReadinessAlerts({
      state: {
        cooldowns: {
          'alpha:m1': cooldown(NOW + 30_000),
          'alpha:m2': cooldown(NOW + 120_000, 'daily_limit'),
          'alpha:m3': cooldown(NOW + 90_000),
        },
      },
      now: NOW,
    });
    expect(ids(result)).toEqual(['rate_limit:alpha']);
    expect(result.alerts[0].retryAfterMs).toBe(120_000);
    expect(result.alerts[0].detail).toContain('3 nodes');
    expect(result.alerts[0].detail).toContain('daily_limit');
  });

  it('surfaces live limiter pacing for a provider without a cooldown entry', () => {
    const limiter = new AdaptiveRateLimiter({ now: () => NOW });
    limiter.markRateLimited('alpha', 5_000, NOW);
    const result = evaluateReadinessAlerts({
      state: { quotas: { alpha: quota({ balance: 20 }) } },
      limiter,
      now: NOW,
    });
    expect(ids(result)).toEqual(['rate_limit:alpha']);
    expect(result.alerts[0].retryAfterMs).toBe(5_000);
  });

  it('does not double-report when both the ledger and the limiter hold the provider', () => {
    const limiter = new AdaptiveRateLimiter({ now: () => NOW });
    limiter.markRateLimited('alpha', 45_000, NOW);
    const result = evaluateReadinessAlerts({
      state: { cooldowns: { 'alpha:*': cooldown(NOW + 60_000) } },
      limiter,
      now: NOW,
    });
    expect(ids(result)).toEqual(['rate_limit:alpha']);
    expect(result.alerts[0].retryAfterMs).toBe(60_000);
  });
});

describe('circuit breaker', () => {
  it('escalates incident mode to critical and lists the tripped nodes', () => {
    const snapshot = circuitSnapshot({
      tracked: 3,
      closed: 1,
      open: 2,
      halfOpen: 1,
      incidentMode: true,
      entries: [
        { key: 'alpha:m1', state: 'OPEN', consecutiveFailures: 4, retryAfterMs: 45_000, probing: false },
        { key: 'beta:m1', state: 'OPEN', consecutiveFailures: 3, retryAfterMs: 10_000, probing: false },
        { key: 'gamma:m1', state: 'HALF_OPEN', consecutiveFailures: 2, retryAfterMs: 0, probing: true },
        { key: 'delta:m1', state: 'CLOSED', consecutiveFailures: 0, retryAfterMs: 0, probing: false },
      ],
    });
    const result = evaluateReadinessAlerts({ circuitBreaker: snapshot, now: NOW });
    expect(ids(result)).toEqual([
      'circuit:incident',
      'circuit:alpha:m1:open',
      'circuit:beta:m1:open',
      'circuit:gamma:m1:half_open',
    ]);
    expect(result.alerts[0].severity).toBe('critical');
    expect(result.alerts[0].category).toBe('circuit');
    expect(result.summary).toMatchObject({
      overallStatus: 'critical',
      criticalCount: 1,
      warnCount: 3,
      openCircuits: 3,
      incidentMode: true,
    });
    const openNode = result.alerts[1];
    expect(openNode.providerId).toBe('alpha');
    expect(openNode.retryAfterMs).toBe(45_000);
    expect(openNode.severity).toBe('warn');
    expect(result.alerts[3].detail).toContain('probe in flight');
  });

  it('warns on a single tripped node without incident mode', () => {
    const snapshot = circuitSnapshot({
      tracked: 1,
      open: 1,
      incidentMode: false,
      entries: [{ key: 'alpha:m1', state: 'OPEN', consecutiveFailures: 3, retryAfterMs: 12_000, probing: false }],
    });
    const result = evaluateReadinessAlerts({ circuitBreaker: snapshot, now: NOW });
    expect(ids(result)).toEqual(['circuit:alpha:m1:open']);
    expect(result.summary).toMatchObject({ overallStatus: 'degraded', openCircuits: 1, incidentMode: false });
  });

  it('ignores closed nodes and disabled providers', () => {
    const snapshot = circuitSnapshot({
      tracked: 2,
      closed: 1,
      open: 1,
      incidentMode: false,
      entries: [
        { key: 'alpha:m1', state: 'CLOSED', consecutiveFailures: 0, retryAfterMs: 0, probing: false },
        { key: 'beta:m1', state: 'OPEN', consecutiveFailures: 3, retryAfterMs: 1_000, probing: false },
      ],
    });
    const result = evaluateReadinessAlerts({
      circuitBreaker: snapshot,
      state: { disabledProviders: ['beta'] },
      now: NOW,
    });
    expect(result.alerts).toEqual([]);
    expect(result.summary.openCircuits).toBe(1);
  });
});

describe('provider telemetry', () => {
  it('warns below the success-rate floor and above the p95 budget', () => {
    const result = evaluateReadinessAlerts({
      providerTelemetry: {
        alpha: { runTokens: 10, tokensPerSec: 5, activeCount: 0, recentSuccessRate: 0.59, p95LatencyMs: 400 },
        beta: { runTokens: 10, tokensPerSec: 5, activeCount: 0, recentSuccessRate: 0.9, p95LatencyMs: 12_001 },
      },
      now: NOW,
    });
    expect(ids(result)).toEqual(['latency:alpha:success_rate', 'latency:beta:p95']);
    expect(result.alerts.every((alert) => alert.category === 'latency' && alert.severity === 'warn')).toBe(true);
    expect(result.alerts[1].detail).toContain('12001ms');
  });

  it('stays silent exactly at the thresholds', () => {
    const result = evaluateReadinessAlerts({
      providerTelemetry: {
        alpha: {
          runTokens: 10,
          tokensPerSec: 5,
          activeCount: 0,
          recentSuccessRate: MIN_RECENT_SUCCESS_RATE,
          p95LatencyMs: MAX_P95_LATENCY_MS,
        },
      },
      now: NOW,
    });
    expect(result.alerts).toEqual([]);
  });
});

describe('shaping and safety', () => {
  it('orders alerts by severity, then category, provider and id', () => {
    const result = evaluateReadinessAlerts({
      state: {
        quotas: {
          alpha: quota({ providerId: 'alpha', remainingToday: 0, dailyLimit: 100 }),
          beta: quota({ providerId: 'beta', window5hRemainingFraction: 0.1 }),
          gamma: quota({ providerId: 'gamma', remainingToday: 40, dailyLimit: 100 }),
        },
        cooldowns: { 'delta:*': cooldown(NOW + 3_000) },
      },
      providerTelemetry: {
        epsilon: { runTokens: 0, tokensPerSec: 0, activeCount: 0, recentSuccessRate: 0.2 },
      },
      now: NOW,
    });
    const ranks = result.alerts.map((alert) => READINESS_SEVERITY_RANK[alert.severity]);
    expect(ranks).toEqual([...ranks].sort((left, right) => left - right));
    expect(result.alerts[0].id).toBe('quota:alpha:exhausted');
    expect(new Set(ids(result)).size).toBe(result.alerts.length);
    expect(result.summary).toMatchObject({
      overallStatus: 'critical',
      criticalCount: 1,
      warnCount: 3,
      infoCount: 1,
    });
  });
  it('sanitizes provider labels and never echoes secrets', () => {
    const noisyId = 'bad\nprovider\t' + 'x'.repeat(200);
    const result = evaluateReadinessAlerts({
      state: {
        quotas: {
          [noisyId]: quota({
            providerId: noisyId,
            balance: 0,
            apiKey: 'sk-live-secret',
          } as ProviderQuotaSnapshot),
        },
        cooldowns: { [noisyId + ':*']: cooldown(NOW + 5_000) },
      },
      now: NOW,
    });
    expect(result.alerts.length).toBe(2);
    for (const alert of result.alerts) {
      expect(alert.providerId).toBeDefined();
      expect(alert.providerId!.length).toBeLessThanOrEqual(MAX_ALERT_LABEL_LENGTH);
      expect(/[\u0000-\u001f\u007f]/.test(alert.id)).toBe(false);
      expect(/[\u0000-\u001f\u007f]/.test(alert.detail)).toBe(false);
      expect(alert.title.length).toBeGreaterThan(0);
      expect(alert.suggestedAction.length).toBeGreaterThan(0);
    }
    expect(JSON.stringify(result)).not.toContain('sk-live-secret');
  });

  it('is pure: repeated calls agree and the input is never mutated', () => {
    const state = deepFreeze({
      quotas: {
        alpha: quota({ window5hRemainingFraction: 0.04 }),
        beta: quota({ remainingToday: 40, dailyLimit: 100 }),
      },
      cooldowns: { 'gamma:*': cooldown(NOW + 15_000) },
    });
    const breaker = deepFreeze(
      circuitSnapshot({
        tracked: 1,
        open: 1,
        incidentMode: false,
        entries: [{ key: 'alpha:m1', state: 'OPEN', consecutiveFailures: 3, retryAfterMs: 2_000, probing: false }],
      }),
    );
    const before = JSON.stringify({ state, breaker });
    const first = evaluateReadinessAlerts({ state, circuitBreaker: breaker, now: NOW });
    const second = evaluateReadinessAlerts({ state, circuitBreaker: breaker, now: NOW });
    expect(first).toEqual(second);
    expect(JSON.stringify({ state, breaker })).toBe(before);
  });
});
