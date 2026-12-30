/**
 * Rate-limit quota driver (Contract v1 §2, §3).
 * Parses x-ratelimit-* / retry-after headers, tracks UTC-day request counts,
 * and computes 429 cooldowns (retryAfterSec, next UTC midnight for daily
 * exhaustion, or a 60s default).
 */
import type { CooldownEntry, ProviderConfig, ProviderQuotaSnapshot } from '../types';
import { parseRetryAfter } from '../../proxy/requestOptions';

export interface RateLimitHeaders {
  limit?: number;
  remaining?: number;
  resetAt?: number;
  retryAfterSec?: number;
}

function headerValue(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
  const raw = headers[name] ?? headers[name.toLowerCase()];
  return Array.isArray(raw) ? raw[0] : raw;
}

function toNumber(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number(value.trim());
  return Number.isFinite(parsed) ? parsed : undefined;
}

// Magnitudes above these bounds are absolute epoch timestamps rather than a
// relative "seconds until reset" duration.
const MS_TIMESTAMP_THRESHOLD = 1e12;
const SECONDS_TIMESTAMP_THRESHOLD = 1e9;

/**
 * Interpret a reset header as an absolute epoch timestamp (auto-detecting
 * seconds vs milliseconds by magnitude) or, for small values, a relative
 * duration expressed in seconds. Falls back to HTTP-date parsing.
 */
export function parseResetAt(raw: string, now = Date.now()): number | undefined {
  const value = toNumber(raw);
  if (value !== undefined) {
    if (value >= MS_TIMESTAMP_THRESHOLD) return value; // epoch milliseconds
    if (value >= SECONDS_TIMESTAMP_THRESHOLD) return value * 1000; // epoch seconds
    return now + value * 1000; // relative seconds
  }
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Parse common rate-limit headers (OpenAI/Anthropic/OpenRouter variants). */
export function parseRateLimitHeaders(
  headers: Record<string, string | string[] | undefined>,
  now = Date.now(),
): RateLimitHeaders {
  const limit = toNumber(
    headerValue(headers, 'x-ratelimit-limit-requests') ??
      headerValue(headers, 'x-ratelimit-limit') ??
      headerValue(headers, 'anthropic-ratelimit-requests-limit') ??
      headerValue(headers, 'anthropic-ratelimit-tokens-limit') ??
      headerValue(headers, 'x-ratelimit-limit-tokens'),
  );
  const remaining = toNumber(
    headerValue(headers, 'x-ratelimit-remaining-requests') ??
      headerValue(headers, 'x-ratelimit-remaining') ??
      headerValue(headers, 'anthropic-ratelimit-requests-remaining') ??
      headerValue(headers, 'anthropic-ratelimit-tokens-remaining') ??
      headerValue(headers, 'x-ratelimit-remaining-tokens'),
  );
  const resetRaw =
    headerValue(headers, 'x-ratelimit-reset-requests') ??
    headerValue(headers, 'x-ratelimit-reset') ??
    headerValue(headers, 'anthropic-ratelimit-requests-reset') ??
    headerValue(headers, 'anthropic-ratelimit-tokens-reset') ??
    headerValue(headers, 'x-ratelimit-reset-tokens');
  const resetAt = resetRaw ? parseResetAt(resetRaw, now) : undefined;
  const retryAfterMs = parseRetryAfter(headerValue(headers, 'retry-after'), now);
  const retryAfterSec = retryAfterMs > 0 ? Math.ceil(retryAfterMs / 1000) : undefined;
  return {
    ...(limit !== undefined ? { limit } : {}),
    ...(remaining !== undefined ? { remaining } : {}),
    ...(resetAt !== undefined ? { resetAt } : {}),
    ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
  };
}

/** Next UTC midnight in ms. */
export function nextUtcMidnight(now = Date.now()): number {
  const date = new Date(now);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1);
}

function utcDay(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

export class RateLimitTracker {
  private readonly counts = new Map<string, { day: string; count: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  record(providerId: string): number {
    const day = utcDay(this.now());
    const entry = this.counts.get(providerId);
    if (!entry || entry.day !== day) {
      this.counts.set(providerId, { day, count: 1 });
      return 1;
    }
    entry.count += 1;
    return entry.count;
  }

  countToday(providerId: string): number {
    const entry = this.counts.get(providerId);
    return entry && entry.day === utcDay(this.now()) ? entry.count : 0;
  }
}

/**
 * Compute the cooldown for a 429. Daily exhaustion (remaining === 0) waits until
 * the next UTC midnight; otherwise retry-after, else 60s.
 */
export function computeRateLimitCooldown(
  headers: RateLimitHeaders,
  now = Date.now(),
): CooldownEntry {
  if (headers.remaining === 0) {
    const until = nextUtcMidnight(now);
    return { until: new Date(until).toISOString(), reason: 'daily_limit', retryAfterSec: Math.ceil((until - now) / 1000) };
  }
  const retryAfterSec = headers.retryAfterSec ?? 60;
  return {
    until: new Date(now + retryAfterSec * 1000).toISOString(),
    reason: 'rate_limit',
    retryAfterSec,
  };
}

export function rateLimitSnapshot(
  provider: ProviderConfig,
  headers: RateLimitHeaders,
  requestsToday: number,
): ProviderQuotaSnapshot {
  const dailyLimit = headers.limit;
  const remainingToday = headers.remaining ?? (dailyLimit !== undefined ? Math.max(0, dailyLimit - requestsToday) : undefined);
  const exhausted = remainingToday === 0;
  return {
    providerId: provider.id,
    driver: 'rate_limit',
    status: exhausted ? 'cooldown' : remainingToday !== undefined && remainingToday <= 5 ? 'warn' : 'ok',
    source: 'rate_limit',
    ...(remainingToday !== undefined ? { remainingToday } : {}),
    ...(dailyLimit !== undefined ? { dailyLimit } : {}),
    updatedAt: new Date().toISOString(),
    ...(exhausted ? { cooldownUntil: new Date(nextUtcMidnight()).toISOString(), cooldownReason: 'daily_limit' } : {}),
  };
}

export interface AdaptiveRateLimiterOptions {
  /** Max concurrent in-flight slots allowed per key. Default 4. */
  maxConcurrencyPerKey?: number;
  /** Default `acquireSlot` max wait (ms). Default 30000. */
  defaultMaxWaitMs?: number;
  /** Hard cap on the learned per-request spacing (ms). Default 60000. */
  maxSpacingMs?: number;
  /** Injectable clock (defaults to `Date.now`). */
  now?: () => number;
}

export interface AcquireSlotOptions {
  /** Max time to wait in the FIFO queue before giving up (ms). */
  maxWaitMs?: number;
  /** Optional abort signal to cancel a queued acquisition. */
  signal?: AbortSignal;
}

export type AcquireSlotResult =
  | { acquired: true; waitMs: number; release: () => void }
  | { acquired: false; retryAfterMs: number; reason: 'timeout' | 'max_wait_exceeded' | 'aborted' };

/** Snapshot of the learned/real-time limiter state for one key. */
export interface RateLimiterKeyState {
  limit?: number;
  remaining?: number;
  resetAt?: number;
  minSpacingMs: number;
  limitedUntil: number;
  nextAllowedAt: number;
  inFlight: number;
  queued: number;
}

interface LimiterWaiter {
  resolve: (result: AcquireSlotResult) => void;
  enqueuedAt: number;
  deadline: number;
  signal?: AbortSignal;
  onAbort?: () => void;
  settled: boolean;
}

interface LimiterKeyInternal {
  limit?: number;
  remaining?: number;
  resetAt?: number;
  minSpacingMs: number;
  limitedUntil: number;
  nextAllowedAt: number;
  inFlight: number;
  queue: LimiterWaiter[];
  timer: ReturnType<typeof setTimeout> | null;
}

/**
 * Zero-dependency adaptive rate limiter keyed by `providerId:accountKey`.
 * Learns remaining/reset/spacing from response headers, then paces and queues
 * callers (FIFO) instead of letting them collide into a 429. Callers can bail
 * out early (and switch providers) when the known wait exceeds their budget.
 */
export class AdaptiveRateLimiter {
  private readonly maxConcurrency: number;
  private readonly defaultMaxWaitMs: number;
  private readonly maxSpacingMs: number;
  private readonly now: () => number;
  private readonly states = new Map<string, LimiterKeyInternal>();

  constructor(options: AdaptiveRateLimiterOptions = {}) {
    this.maxConcurrency = Math.max(1, options.maxConcurrencyPerKey ?? 4);
    this.defaultMaxWaitMs = Math.max(0, options.defaultMaxWaitMs ?? 30_000);
    this.maxSpacingMs = Math.max(0, options.maxSpacingMs ?? 60_000);
    this.now = options.now ?? Date.now;
  }

  private state(key: string): LimiterKeyInternal {
    let state = this.states.get(key);
    if (!state) {
      state = { minSpacingMs: 0, limitedUntil: 0, nextAllowedAt: 0, inFlight: 0, queue: [], timer: null };
      this.states.set(key, state);
    }
    return state;
  }

  private refreshWindow(state: LimiterKeyInternal, now: number): void {
    if (state.resetAt !== undefined && now >= state.resetAt) {
      state.remaining = state.limit;
      state.resetAt = undefined;
      state.minSpacingMs = 0;
    }
  }

  private gateAt(state: LimiterKeyInternal): number {
    const exhausted = state.remaining === 0 && state.resetAt !== undefined ? state.resetAt : 0;
    return Math.max(state.limitedUntil, state.nextAllowedAt, exhausted);
  }

  /** Learn remaining/reset/spacing from a provider response's headers. */
  observeHeaders(
    key: string,
    headers: Record<string, string | string[] | undefined>,
    now = this.now(),
  ): RateLimitHeaders {
    const parsed = parseRateLimitHeaders(headers, now);
    const state = this.state(key);
    this.refreshWindow(state, now);
    if (parsed.limit !== undefined) state.limit = parsed.limit;
    if (parsed.remaining !== undefined) state.remaining = parsed.remaining;
    if (parsed.resetAt !== undefined) state.resetAt = parsed.resetAt;
    if (parsed.remaining !== undefined && parsed.remaining > 0 && state.resetAt !== undefined && state.resetAt > now) {
      // Spread the remaining calls evenly until the window resets (uniform pacing).
      const spacing = (state.resetAt - now) / parsed.remaining;
      state.minSpacingMs = Math.min(this.maxSpacingMs, Math.max(0, spacing));
    } else if (parsed.remaining === 0) {
      state.minSpacingMs = 0;
    }
    if (parsed.retryAfterSec !== undefined) {
      state.limitedUntil = Math.max(state.limitedUntil, now + parsed.retryAfterSec * 1000);
    }
    this.pump(key, state);
    return parsed;
  }

  /** Apply a 429: hold the key for `retryAfterMs` and wake any queued waiters. */
  markRateLimited(key: string, retryAfterMs: number, now = this.now()): void {
    const state = this.state(key);
    const wait = Math.max(0, retryAfterMs);
    state.limitedUntil = Math.max(state.limitedUntil, now + wait);
    if (state.remaining !== undefined) state.remaining = 0;
    this.pump(key, state);
  }

  /**
   * Acquire a concurrency slot for `key`. On a short rate-limit/pacing gate or
   * the per-key concurrency cap, wait in FIFO order bounded by `maxWaitMs` and an
   * optional `AbortSignal`. When the known wait already exceeds `maxWaitMs`,
   * resolve immediately with `{ acquired: false, retryAfterMs }` so the caller can
   * switch providers.
   */
  acquireSlot(key: string, options: AcquireSlotOptions = {}): Promise<AcquireSlotResult> {
    const now = this.now();
    const state = this.state(key);
    const maxWaitMs = Math.max(0, options.maxWaitMs ?? this.defaultMaxWaitMs);
    if (options.signal?.aborted) {
      return Promise.resolve({ acquired: false, retryAfterMs: 0, reason: 'aborted' });
    }
    this.refreshWindow(state, now);
    const timeWait = Math.max(0, this.gateAt(state) - now);
    if (timeWait > maxWaitMs) {
      return Promise.resolve({ acquired: false, retryAfterMs: timeWait, reason: 'max_wait_exceeded' });
    }
    return new Promise<AcquireSlotResult>((resolve) => {
      const waiter: LimiterWaiter = { resolve, enqueuedAt: now, deadline: now + maxWaitMs, settled: false };
      if (options.signal) {
        waiter.signal = options.signal;
        waiter.onAbort = () => {
          if (waiter.settled) return;
          const index = state.queue.indexOf(waiter);
          if (index >= 0) state.queue.splice(index, 1);
          this.settle(waiter, { acquired: false, retryAfterMs: 0, reason: 'aborted' });
          this.pump(key, state);
        };
        options.signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      state.queue.push(waiter);
      this.pump(key, state);
    });
  }

  /** Read the current learned/real-time state for a key (undefined if never seen). */
  getState(key: string): RateLimiterKeyState | undefined {
    const state = this.states.get(key);
    if (!state) return undefined;
    this.refreshWindow(state, this.now());
    return {
      limit: state.limit,
      remaining: state.remaining,
      resetAt: state.resetAt,
      minSpacingMs: state.minSpacingMs,
      limitedUntil: state.limitedUntil,
      nextAllowedAt: state.nextAllowedAt,
      inFlight: state.inFlight,
      queued: state.queue.length,
    };
  }

  private settle(waiter: LimiterWaiter, result: AcquireSlotResult): void {
    if (waiter.settled) return;
    waiter.settled = true;
    if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
    waiter.resolve(result);
  }

  private schedule(key: string, state: LimiterKeyInternal, delayMs: number): void {
    if (state.timer) return;
    const delay = Math.max(1, Math.ceil(delayMs));
    state.timer = setTimeout(() => {
      state.timer = null;
      this.pump(key, state);
    }, delay);
    (state.timer as { unref?: () => void }).unref?.();
  }

  private admit(state: LimiterKeyInternal, now: number): void {
    state.inFlight += 1;
    state.nextAllowedAt = now + state.minSpacingMs;
    if (state.remaining !== undefined && state.remaining > 0) state.remaining -= 1;
  }

  private release(key: string): void {
    const state = this.states.get(key);
    if (!state) return;
    if (state.inFlight > 0) state.inFlight -= 1;
    this.pump(key, state);
  }

  private pump(key: string, state: LimiterKeyInternal): void {
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    this.refreshWindow(state, this.now());
    while (state.queue.length > 0) {
      const now = this.now();
      const head = state.queue[0];
      if (head.settled) {
        state.queue.shift();
        continue;
      }
      if (now >= head.deadline) {
        state.queue.shift();
        this.settle(head, { acquired: false, retryAfterMs: Math.max(0, this.gateAt(state) - now), reason: 'timeout' });
        continue;
      }
      if (state.inFlight >= this.maxConcurrency) {
        this.schedule(key, state, head.deadline - now);
        break;
      }
      const gate = this.gateAt(state);
      if (now < gate) {
        this.schedule(key, state, Math.min(gate, head.deadline) - now);
        break;
      }
      state.queue.shift();
      this.admit(state, now);
      this.settle(head, { acquired: true, waitMs: now - head.enqueuedAt, release: () => this.release(key) });
    }
  }
}

/**
 * Lightweight single-flight map: concurrent `run` calls for the same key share
 * one in-flight promise (bounded fan-in for Auth/Token/Quota refreshes). The
 * entry is cleared on both success and failure so later callers re-run.
 */
export class SingleFlightMap<T = unknown> {
  private readonly inflight = new Map<string, Promise<T>>();

  run(key: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const promise = (async () => {
      try {
        return await fn();
      } finally {
        this.inflight.delete(key);
      }
    })();
    this.inflight.set(key, promise);
    return promise;
  }

  has(key: string): boolean {
    return this.inflight.has(key);
  }

  get size(): number {
    return this.inflight.size;
  }
}

export const sharedAdaptiveRateLimiter = new AdaptiveRateLimiter();
