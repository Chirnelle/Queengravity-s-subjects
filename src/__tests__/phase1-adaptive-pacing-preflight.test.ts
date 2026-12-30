import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdaptiveRateLimiter, SingleFlightMap, parseRateLimitHeaders } from '../hub/quota/rateLimit';
import { evaluateQuotaPreflight } from '../hub/quota/preflight';
import type { ProviderQuotaSnapshot } from '../hub/types';

function snapshot(overrides: Partial<ProviderQuotaSnapshot> = {}): ProviderQuotaSnapshot {
  return { providerId: 'p', driver: 'rate_limit', status: 'ok', source: 'rate_limit', ...overrides };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('parseRateLimitHeaders — extended header variants', () => {
  it('parses Anthropic ratelimit headers with an ISO reset', () => {
    const now = Date.parse('2025-01-01T00:00:00.000Z');
    const parsed = parseRateLimitHeaders(
      {
        'anthropic-ratelimit-requests-limit': '50',
        'anthropic-ratelimit-requests-remaining': '12',
        'anthropic-ratelimit-requests-reset': '2025-01-01T00:05:00.000Z',
      },
      now,
    );
    expect(parsed.limit).toBe(50);
    expect(parsed.remaining).toBe(12);
    expect(parsed.resetAt).toBe(Date.parse('2025-01-01T00:05:00.000Z'));
  });

  it('parses x-ratelimit-reset-tokens as relative seconds', () => {
    const now = Date.parse('2025-01-01T00:00:00.000Z');
    const parsed = parseRateLimitHeaders({ 'x-ratelimit-reset-tokens': '42' }, now);
    expect(parsed.resetAt).toBe(now + 42_000);
  });

  it('auto-detects epoch-seconds vs epoch-milliseconds reset timestamps', () => {
    const now = Date.parse('2025-01-01T00:00:00.000Z');
    const seconds = parseRateLimitHeaders({ 'x-ratelimit-reset': '1700000000' }, now);
    expect(seconds.resetAt).toBe(1_700_000_000_000);
    const millis = parseRateLimitHeaders({ 'x-ratelimit-reset': '1700000000123' }, now);
    expect(millis.resetAt).toBe(1_700_000_000_123);
    // Small values stay relative durations in seconds (legacy behaviour).
    const relative = parseRateLimitHeaders({ 'x-ratelimit-reset': '30' }, now);
    expect(relative.resetAt).toBe(now + 30_000);
  });
});

describe('AdaptiveRateLimiter', () => {
  it('learns remaining/reset/spacing from response headers', () => {
    const now = 1_000_000;
    const limiter = new AdaptiveRateLimiter({ now: () => now });
    limiter.observeHeaders('p:a', {
      'x-ratelimit-limit': '10',
      'x-ratelimit-remaining': '10',
      'x-ratelimit-reset-requests': '100',
    });
    const state = limiter.getState('p:a');
    expect(state).toBeDefined();
    expect(state?.limit).toBe(10);
    expect(state?.remaining).toBe(10);
    expect(state?.resetAt).toBe(now + 100_000);
    expect(state?.minSpacingMs).toBe(10_000); // 100s / 10 requests
  });

  it('queues FIFO past the per-key concurrency cap', async () => {
    const limiter = new AdaptiveRateLimiter({ maxConcurrencyPerKey: 1 });
    const first = await limiter.acquireSlot('p:a', { maxWaitMs: 5000 });
    expect(first.acquired).toBe(true);

    let secondDone = false;
    const secondPromise = limiter
      .acquireSlot('p:a', { maxWaitMs: 5000 })
      .then((result) => {
        secondDone = true;
        return result;
      });
    await Promise.resolve();
    expect(secondDone).toBe(false);
    expect(limiter.getState('p:a')?.queued).toBe(1);

    if (first.acquired) first.release();
    const second = await secondPromise;
    expect(second.acquired).toBe(true);
    if (second.acquired) second.release();
  });

  it('fails fast when the known wait exceeds maxWaitMs', async () => {
    const limiter = new AdaptiveRateLimiter({ now: () => 1_000_000 });
    limiter.markRateLimited('p:a', 8000);
    const result = await limiter.acquireSlot('p:a', { maxWaitMs: 1000 });
    expect(result.acquired).toBe(false);
    if (!result.acquired) {
      expect(result.retryAfterMs).toBe(8000);
      expect(result.reason).toBe('max_wait_exceeded');
    }
  });

  it('waits out a short rate-limit instead of failing', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2025-01-01T00:00:00.000Z'));
    const limiter = new AdaptiveRateLimiter();
    limiter.markRateLimited('p:a', 2000);

    let done = false;
    const promise = limiter.acquireSlot('p:a', { maxWaitMs: 5000 }).then((result) => {
      done = true;
      return result;
    });
    await vi.advanceTimersByTimeAsync(1500);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    const result = await promise;
    expect(result.acquired).toBe(true);
    if (result.acquired) result.release();
  });

  it('paces admissions by the learned spacing', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2025-01-01T00:00:00.000Z'));
    const limiter = new AdaptiveRateLimiter();
    limiter.observeHeaders('p:a', {
      'x-ratelimit-limit': '10',
      'x-ratelimit-remaining': '10',
      'x-ratelimit-reset-requests': '100',
    });

    const first = await limiter.acquireSlot('p:a', { maxWaitMs: 60_000 });
    expect(first.acquired).toBe(true);

    let secondDone = false;
    const secondPromise = limiter.acquireSlot('p:a', { maxWaitMs: 60_000 }).then((result) => {
      secondDone = true;
      return result;
    });
    await vi.advanceTimersByTimeAsync(9000);
    expect(secondDone).toBe(false);
    await vi.advanceTimersByTimeAsync(1500);
    const second = await secondPromise;
    expect(second.acquired).toBe(true);
    if (first.acquired) first.release();
    if (second.acquired) second.release();
  });

  it('aborts a queued acquisition via AbortSignal', async () => {
    const limiter = new AdaptiveRateLimiter({ maxConcurrencyPerKey: 1 });
    const first = await limiter.acquireSlot('p:a', { maxWaitMs: 5000 });
    expect(first.acquired).toBe(true);

    const controller = new AbortController();
    const pending = limiter.acquireSlot('p:a', { maxWaitMs: 5000, signal: controller.signal });
    await Promise.resolve();
    controller.abort();
    const result = await pending;
    expect(result.acquired).toBe(false);
    if (!result.acquired) expect(result.reason).toBe('aborted');
    if (first.acquired) first.release();
  });
});

describe('SingleFlightMap', () => {
  it('deduplicates concurrent calls for the same key', async () => {
    const map = new SingleFlightMap<number>();
    let calls = 0;
    let resolveFn: (value: number) => void = () => {};
    const fn = () => {
      calls += 1;
      return new Promise<number>((resolve) => {
        resolveFn = resolve;
      });
    };
    const a = map.run('k', fn);
    const b = map.run('k', fn);
    expect(calls).toBe(1);
    expect(map.has('k')).toBe(true);
    resolveFn(7);
    await expect(Promise.all([a, b])).resolves.toEqual([7, 7]);
    expect(map.has('k')).toBe(false);
    expect(map.size).toBe(0);
  });

  it('re-runs after completion and propagates rejection with cleanup', async () => {
    const map = new SingleFlightMap<number>();
    let calls = 0;
    await expect(
      map.run('k', async () => {
        calls += 1;
        return 1;
      }),
    ).resolves.toBe(1);
    await expect(
      map.run('k', async () => {
        calls += 1;
        return 2;
      }),
    ).resolves.toBe(2);
    expect(calls).toBe(2);

    await expect(
      map.run('bad', async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(map.has('bad')).toBe(false);
  });
});

describe('evaluateQuotaPreflight', () => {
  const now = Date.parse('2025-01-01T00:00:00.000Z');

  it('proceeds when the budget is healthy', () => {
    const result = evaluateQuotaPreflight({ snapshot: snapshot({ remainingToday: 8, dailyLimit: 10 }), now });
    expect(result.decision).toBe('proceed');
    expect(result.usedFraction).toBeCloseTo(0.2, 5);
    expect(result.resetUrgencyBonus).toBe(0);
  });

  it('warns at or above 80% usage', () => {
    const daily = evaluateQuotaPreflight({ snapshot: snapshot({ remainingToday: 1, dailyLimit: 10 }), now });
    expect(daily.decision).toBe('warn');

    const windowed = evaluateQuotaPreflight({ snapshot: snapshot({ window5hRemainingPercent: 15 }), now });
    expect(windowed.decision).toBe('warn');
    expect(windowed.usedFraction).toBeCloseTo(0.85, 5);
  });

  it('skips at or above 95% usage or when exhausted', () => {
    const low = evaluateQuotaPreflight({ snapshot: snapshot({ window5hRemainingPercent: 2 }), now });
    expect(low.decision).toBe('skip');

    const zero = evaluateQuotaPreflight({ snapshot: snapshot({ remainingToday: 0, dailyLimit: 10 }), now });
    expect(zero.decision).toBe('skip');

    const cooldown = evaluateQuotaPreflight({ snapshot: snapshot({ status: 'cooldown' }), now });
    expect(cooldown.decision).toBe('skip');
  });

  it('adds a reset-urgency bonus only for expiring free/rolling quota', () => {
    const near = evaluateQuotaPreflight({
      snapshot: snapshot({ window5hRemainingPercent: 60 }),
      now,
      freeOrRollingReset: true,
      resetAt: now + 30 * 60 * 1000, // 30 min into the 5h cycle
    });
    expect(near.resetUrgencyBonus).toBeGreaterThan(0);

    const far = evaluateQuotaPreflight({
      snapshot: snapshot({ window5hRemainingPercent: 60 }),
      now,
      freeOrRollingReset: true,
      resetAt: now + 4.9 * 60 * 60 * 1000,
    });
    expect(far.resetUrgencyBonus).toBe(0);

    const paid = evaluateQuotaPreflight({
      snapshot: snapshot({ balance: 40 }),
      now,
      freeOrRollingReset: false,
      resetAt: now + 10 * 60 * 1000,
    });
    expect(paid.resetUrgencyBonus).toBe(0);
  });

  it('folds live limiter state into the decision', () => {
    const limiter = new AdaptiveRateLimiter({ now: () => now });
    limiter.observeHeaders('p', { 'x-ratelimit-limit': '10', 'x-ratelimit-remaining': '1' });
    const result = evaluateQuotaPreflight({ snapshot: snapshot(), limiter, key: 'p', now });
    expect(result.remainingFraction).toBeCloseTo(0.1, 5);
    expect(result.decision).toBe('warn');
  });

  it('downgrades a healthy provider that is currently rate-limited', () => {
    const clock = now;
    const limiter = new AdaptiveRateLimiter({ now: () => clock });
    limiter.markRateLimited('q', 5000, now);
    const result = evaluateQuotaPreflight({
      snapshot: snapshot({ providerId: 'q' }),
      limiter,
      key: 'q',
      now,
    });
    expect(result.decision).toBe('warn');
    expect(result.reason).toContain('rate limited');
  });
});
