/**
 * Phase 1 / Track A — three-state circuit breaker + graded error classification.
 */
import { describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_CIRCUIT_MAX_COOLDOWN_MS,
  NodeCircuitBreakerRegistry,
} from '../hub/state/circuitBreaker';
import {
  cooldownUntilMs,
  isCoolingDownInState,
  setCooldownInState,
  setCooldownPreserveLonger,
} from '../hub/state/cooldownState';
import {
  ACCOUNT_DEACTIVATED_COOLDOWN_SEC,
  classifyError,
  executeWithFallback,
  resolveRetryAfterCooldownSec,
  type Candidate,
} from '../hub/fallbackRouter';

/** Build a registry backed by a mutable clock so cooldown math is deterministic. */
function makeRegistry(options: ConstructorParameters<typeof NodeCircuitBreakerRegistry>[0] = {}) {
  let clock = 1_000_000;
  const registry = new NodeCircuitBreakerRegistry(options, () => clock);
  return {
    registry,
    advance(ms: number) {
      clock += ms;
    },
    set(ms: number) {
      clock = ms;
    },
    now: () => clock,
  };
}

const ISO = (ms: number) => new Date(ms).toISOString();

describe('NodeCircuitBreakerRegistry — CLOSED → OPEN', () => {
  it('opens only after the configured consecutive-failure threshold', () => {
    const { registry } = makeRegistry({ defaultThreshold: 2, baseCooldownMs: 1000 });
    registry.recordFailure('a:m', 'error');
    expect(registry.isAvailable('a:m')).toBe(true);
    expect(registry.getState('a:m')).toBe('CLOSED');

    registry.recordFailure('a:m', 'error');
    expect(registry.isAvailable('a:m')).toBe(false);
    expect(registry.getState('a:m')).toBe('OPEN');
  });

  it('supports per-error-kind thresholds', () => {
    const { registry } = makeRegistry({
      defaultThreshold: 5,
      thresholdByKind: { quota_exhausted: 1 },
      baseCooldownMs: 1000,
    });
    registry.recordFailure('p:m', 'quota_exhausted');
    expect(registry.getState('p:m')).toBe('OPEN');

    registry.recordFailure('q:m', 'error');
    expect(registry.getState('q:m')).toBe('CLOSED');
  });

  it('resets the consecutive-failure streak on success', () => {
    const { registry } = makeRegistry({ defaultThreshold: 3, baseCooldownMs: 1000 });
    registry.recordFailure('a:m', 'error');
    registry.recordFailure('a:m', 'error');
    registry.recordSuccess('a:m');
    registry.recordFailure('a:m', 'error');
    registry.recordFailure('a:m', 'error');
    expect(registry.getState('a:m')).toBe('CLOSED');
    expect(registry.getSnapshot().tracked).toBe(1);
    expect(registry.getSnapshot().entries[0].consecutiveFailures).toBe(2);
  });
});

describe('NodeCircuitBreakerRegistry — OPEN → HALF_OPEN → CLOSED', () => {
  it('enters HALF_OPEN after the cooldown and admits exactly one probe', () => {
    const env = makeRegistry({ defaultThreshold: 1, baseCooldownMs: 1000 });
    env.registry.recordFailure('k', 'error');
    expect(env.registry.isAvailable('k')).toBe(false);

    env.advance(1000);
    expect(env.registry.getState('k')).toBe('HALF_OPEN');
    expect(env.registry.tryAcquireProbe('k')).toBe(true);
    // Only a single probe is allowed at a time.
    expect(env.registry.tryAcquireProbe('k')).toBe(false);
  });

  it('closes and zeroes the counter when the probe succeeds', () => {
    const env = makeRegistry({ defaultThreshold: 1, baseCooldownMs: 1000 });
    env.registry.recordFailure('k', 'error');
    env.advance(1000);
    expect(env.registry.tryAcquireProbe('k')).toBe(true);

    env.registry.recordSuccess('k');
    expect(env.registry.getState('k')).toBe('CLOSED');
    expect(env.registry.isAvailable('k')).toBe(true);
    expect(env.registry.getSnapshot().tracked).toBe(0);
  });

  it('releases a probe slot on cancel without changing state', () => {
    const env = makeRegistry({ defaultThreshold: 1, baseCooldownMs: 1000 });
    env.registry.recordFailure('k', 'error');
    env.advance(1000);
    expect(env.registry.tryAcquireProbe('k')).toBe(true);
    env.registry.cancelProbe('k');
    expect(env.registry.getState('k')).toBe('HALF_OPEN');
    expect(env.registry.tryAcquireProbe('k')).toBe(true);
  });

  it('re-opens with doubled backoff when the probe fails, capped at 30 minutes', () => {
    const env = makeRegistry({ defaultThreshold: 1, baseCooldownMs: 1000, maxCooldownMs: 4000 });

    env.registry.recordFailure('k', 'error'); // open, cooldown 1000
    expect(env.registry.getSnapshot().entries[0].retryAfterMs).toBe(1000);

    env.advance(1000);
    expect(env.registry.tryAcquireProbe('k')).toBe(true);
    env.registry.recordFailure('k', 'error'); // reopen, cooldown doubles -> 2000
    expect(env.registry.getState('k')).toBe('OPEN');
    expect(env.registry.getSnapshot().entries[0].retryAfterMs).toBe(2000);

    env.advance(2000);
    expect(env.registry.tryAcquireProbe('k')).toBe(true);
    env.registry.recordFailure('k', 'error'); // 4000 (2000 * 2)
    expect(env.registry.getSnapshot().entries[0].retryAfterMs).toBe(4000);

    env.advance(4000);
    expect(env.registry.tryAcquireProbe('k')).toBe(true);
    env.registry.recordFailure('k', 'error'); // would be 8000, capped at 4000
    expect(env.registry.getSnapshot().entries[0].retryAfterMs).toBe(4000);
  });

  it('defaults the backoff ceiling to 30 minutes', () => {
    expect(DEFAULT_CIRCUIT_MAX_COOLDOWN_MS).toBe(30 * 60 * 1000);
  });
});

describe('NodeCircuitBreakerRegistry — incident mode / snapshot / reset', () => {
  it('flags incident mode only when more than half the candidates are OPEN', () => {
    const { registry } = makeRegistry({ defaultThreshold: 1, baseCooldownMs: 10_000 });
    registry.recordFailure('a', 'error');
    registry.recordFailure('b', 'error');

    expect(registry.isIncidentMode([])).toBe(false);
    expect(registry.isIncidentMode(['a', 'b', 'c', 'd'])).toBe(false); // 2/4 = 50%
    expect(registry.isIncidentMode(['a', 'b', 'c'])).toBe(true); // 2/3 > 50%
    expect(registry.isIncidentMode(['a', 'b', 'x'])).toBe(true); // 2/3, unknown key ignored
  });

  it('exports a sanitized snapshot with state counts', () => {
    const { registry } = makeRegistry({ defaultThreshold: 1, baseCooldownMs: 10_000 });
    registry.recordFailure('a', 'error');
    registry.recordFailure('b', 'error');

    const snapshot = registry.getSnapshot();
    expect(snapshot.tracked).toBe(2);
    expect(snapshot.open).toBe(2);
    expect(snapshot.halfOpen).toBe(0);
    expect(snapshot.closed).toBe(0);
    expect(snapshot.incidentMode).toBe(true);
    expect(snapshot.entries.map((e) => e.key).sort()).toEqual(['a', 'b']);
    // Plain data only — safe to JSON-serialize for HUD/health endpoints.
    expect(() => JSON.stringify(snapshot)).not.toThrow();
  });

  it('resets a single key or the whole registry', () => {
    const { registry } = makeRegistry({ defaultThreshold: 1, baseCooldownMs: 10_000 });
    registry.recordFailure('a', 'error');
    registry.recordFailure('b', 'error');

    registry.reset('a');
    expect(registry.getSnapshot().tracked).toBe(1);
    expect(registry.getState('a')).toBe('CLOSED');

    registry.reset();
    expect(registry.getSnapshot().tracked).toBe(0);
  });
});

describe('setCooldownPreserveLonger', () => {
  it('keeps an already-active, longer cooldown instead of shortening it', () => {
    const now = Date.now();
    const state = { cooldowns: {} as Record<string, { until: string; reason: string }> };
    setCooldownInState(state as never, 'p:m', { until: ISO(now + 600_000), reason: 'quota_exhausted' }, now);

    setCooldownPreserveLonger(state as never, 'p:m', { until: ISO(now + 60_000), reason: '429' }, now);
    expect(cooldownUntilMs(state.cooldowns['p:m'])).toBe(now + 600_000);
    expect(state.cooldowns['p:m'].reason).toBe('quota_exhausted');
  });

  it('extends the cooldown when the incoming entry is longer', () => {
    const now = Date.now();
    const state = { cooldowns: {} as Record<string, { until: string; reason: string }> };
    setCooldownInState(state as never, 'p:m', { until: ISO(now + 60_000), reason: '429' }, now);

    setCooldownPreserveLonger(state as never, 'p:m', { until: ISO(now + 600_000), reason: 'quota_exhausted' }, now);
    expect(cooldownUntilMs(state.cooldowns['p:m'])).toBe(now + 600_000);
    expect(state.cooldowns['p:m'].reason).toBe('quota_exhausted');
  });

  it('applies the new entry when the existing cooldown already expired', () => {
    const now = Date.now();
    const state = { cooldowns: {} as Record<string, { until: string; reason: string }> };
    setCooldownInState(state as never, 'p:m', { until: ISO(now - 1000), reason: '429' }, now);

    setCooldownPreserveLonger(state as never, 'p:m', { until: ISO(now + 60_000), reason: '429' }, now);
    expect(cooldownUntilMs(state.cooldowns['p:m'])).toBe(now + 60_000);
  });

  it('remains backward compatible with the existing cooldown exports', () => {
    const now = Date.now();
    const state = { cooldowns: {} as Record<string, { until: string; reason: string }> };
    setCooldownInState(state as never, 'p:m', { until: ISO(now + 1000), reason: '429' }, now);
    expect(isCoolingDownInState(state as never, 'p:m', now)).toBe(true);
    expect(cooldownUntilMs(state.cooldowns['p:m'])).toBe(now + 1000);
  });
});

describe('classifyError — text-first graded classification', () => {
  it('recognizes a deactivated account as a long lock, even under a 429 body', () => {
    expect(
      classifyError({ status: 429, message: 'Your account has been disabled by an administrator' }),
    ).toEqual({ kind: 'account_deactivated', retryAfterSec: ACCOUNT_DEACTIVATED_COOLDOWN_SEC });
    expect(classifyError({ status: 503, message: 'account suspended' }).kind).toBe('account_deactivated');
    expect(classifyError({ message: '账号已停用' }).kind).toBe('account_deactivated');
  });

  it('recognizes an invalid/expired OAuth credential as recoverable', () => {
    expect(classifyError({ message: 'invalid_grant' })).toEqual({ kind: 'oauth_invalid_token' });
    expect(classifyError({ status: 401, message: 'unauthorized' }).kind).toBe('oauth_invalid_token');
    expect(classifyError({ message: 'access token expired' }).kind).toBe('oauth_invalid_token');
  });

  it('recognizes an empty upstream response as retryable', () => {
    expect(classifyError({ message: 'empty response from upstream' })).toEqual({ kind: 'empty_content' });
    expect(classifyError({ message: 'no content returned' }).kind).toBe('empty_content');
    expect(classifyError({ message: '响应为空' }).kind).toBe('empty_content');
  });

  it('preserves the pre-existing status-based classification', () => {
    expect(classifyError({ status: 429, message: 'rate limit exceeded' })).toEqual({ kind: '429' });
    expect(classifyError({ status: 503, message: 'service unavailable' })).toEqual({ kind: '503' });
    expect(classifyError({ code: 'timeout' })).toEqual({ kind: 'timeout' });
    expect(classifyError({ status: 400, message: 'context length exceeded' })).toEqual({ kind: 'context' });
    expect(classifyError({ status: 402, message: 'payment required' }).kind).toBe('quota_exhausted');
    expect(classifyError(Object.assign(new Error('model not found'), { status: 404 })).kind).toBe('503');
  });

  it('falls back to the next candidate for the enhanced error kinds', async () => {
    const candidates: Candidate[] = [
      { nodeKey: 'a:m' } as Candidate,
      { nodeKey: 'b:m' } as Candidate,
    ];
    const onCooldown = vi.fn();
    const outcome = await executeWithFallback({
      candidates,
      fallbackOn: ['quota_exhausted'],
      execute: async (candidate) => {
        if (candidate.nodeKey === 'a:m') throw new Error('account is disabled');
        return `ok:${candidate.nodeKey}`;
      },
      onCooldown,
    });
    expect(outcome.candidate.nodeKey).toBe('b:m');
    expect(onCooldown).toHaveBeenCalledWith('a:m', 'account_deactivated', ACCOUNT_DEACTIVATED_COOLDOWN_SEC);
  });
});

describe('resolveRetryAfterCooldownSec', () => {
  const now = 1_700_000_000_000; // ms epoch

  it('adopts a server hint longer than 60s and suggests resetting the backoff', () => {
    expect(resolveRetryAfterCooldownSec(120, undefined, now, 30)).toEqual({
      cooldownSec: 120,
      fromServerHint: true,
      resetBackoff: true,
    });
  });

  it('ignores a hint of 60s or less and uses local backoff', () => {
    expect(resolveRetryAfterCooldownSec(30, undefined, now, 15)).toEqual({
      cooldownSec: 15,
      fromServerHint: false,
      resetBackoff: false,
    });
    expect(resolveRetryAfterCooldownSec(60, undefined, now, 15)).toEqual({
      cooldownSec: 15,
      fromServerHint: false,
      resetBackoff: false,
    });
  });

  it('auto-detects epoch-ms and epoch-second reset timestamps', () => {
    expect(resolveRetryAfterCooldownSec(undefined, now + 5 * 60 * 1000, now, 30)).toEqual({
      cooldownSec: 300,
      fromServerHint: true,
      resetBackoff: true,
    });
    const secondsNow = Math.floor(now / 1000);
    expect(resolveRetryAfterCooldownSec(undefined, secondsNow + 300, now, 30).cooldownSec).toBe(300);
  });

  it('rounds up fractional waits and takes the larger of the two hints', () => {
    expect(resolveRetryAfterCooldownSec(now + 90_500, undefined, now, 30).cooldownSec).toBe(91);
    expect(resolveRetryAfterCooldownSec(120, now + 600_000, now, 30).cooldownSec).toBe(600);
  });

  it('falls back safely on missing or invalid input', () => {
    expect(resolveRetryAfterCooldownSec(NaN, null, now, 45)).toEqual({
      cooldownSec: 45,
      fromServerHint: false,
      resetBackoff: false,
    });
    expect(resolveRetryAfterCooldownSec(undefined, undefined, now, -5)).toEqual({
      cooldownSec: 0,
      fromServerHint: false,
      resetBackoff: false,
    });
  });
});
