/**
 * Rate-limit quota driver (Contract v1 §2, §3).
 * Parses x-ratelimit-* / retry-after headers, tracks UTC-day request counts,
 * and computes 429 cooldowns (retryAfterSec, next UTC midnight for daily
 * exhaustion, or a 60s default).
 */
import type { CooldownEntry, ProviderConfig, ProviderQuotaSnapshot } from '../types';
export interface RateLimitHeaders {
    limit?: number;
    remaining?: number;
    resetAt?: number;
    retryAfterSec?: number;
}
/**
 * Interpret a reset header as an absolute epoch timestamp (auto-detecting
 * seconds vs milliseconds by magnitude) or, for small values, a relative
 * duration expressed in seconds. Falls back to HTTP-date parsing.
 */
export declare function parseResetAt(raw: string, now?: number): number | undefined;
/** Parse common rate-limit headers (OpenAI/Anthropic/OpenRouter variants). */
export declare function parseRateLimitHeaders(headers: Record<string, string | string[] | undefined>, now?: number): RateLimitHeaders;
/** Next UTC midnight in ms. */
export declare function nextUtcMidnight(now?: number): number;
export declare class RateLimitTracker {
    private readonly now;
    private readonly counts;
    constructor(now?: () => number);
    record(providerId: string): number;
    countToday(providerId: string): number;
}
/**
 * Compute the cooldown for a 429. Daily exhaustion (remaining === 0) waits until
 * the next UTC midnight; otherwise retry-after, else 60s.
 */
export declare function computeRateLimitCooldown(headers: RateLimitHeaders, now?: number): CooldownEntry;
export declare function rateLimitSnapshot(provider: ProviderConfig, headers: RateLimitHeaders, requestsToday: number): ProviderQuotaSnapshot;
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
export type AcquireSlotResult = {
    acquired: true;
    waitMs: number;
    release: () => void;
} | {
    acquired: false;
    retryAfterMs: number;
    reason: 'timeout' | 'max_wait_exceeded' | 'aborted';
};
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
/**
 * Zero-dependency adaptive rate limiter keyed by `providerId:accountKey`.
 * Learns remaining/reset/spacing from response headers, then paces and queues
 * callers (FIFO) instead of letting them collide into a 429. Callers can bail
 * out early (and switch providers) when the known wait exceeds their budget.
 */
export declare class AdaptiveRateLimiter {
    private readonly maxConcurrency;
    private readonly defaultMaxWaitMs;
    private readonly maxSpacingMs;
    private readonly now;
    private readonly states;
    constructor(options?: AdaptiveRateLimiterOptions);
    private state;
    private refreshWindow;
    private gateAt;
    /** Learn remaining/reset/spacing from a provider response's headers. */
    observeHeaders(key: string, headers: Record<string, string | string[] | undefined>, now?: number): RateLimitHeaders;
    /** Apply a 429: hold the key for `retryAfterMs` and wake any queued waiters. */
    markRateLimited(key: string, retryAfterMs: number, now?: number): void;
    /**
     * Acquire a concurrency slot for `key`. On a short rate-limit/pacing gate or
     * the per-key concurrency cap, wait in FIFO order bounded by `maxWaitMs` and an
     * optional `AbortSignal`. When the known wait already exceeds `maxWaitMs`,
     * resolve immediately with `{ acquired: false, retryAfterMs }` so the caller can
     * switch providers.
     */
    acquireSlot(key: string, options?: AcquireSlotOptions): Promise<AcquireSlotResult>;
    /** Read the current learned/real-time state for a key (undefined if never seen). */
    getState(key: string): RateLimiterKeyState | undefined;
    private settle;
    private schedule;
    private admit;
    private release;
    private pump;
}
/**
 * Lightweight single-flight map: concurrent `run` calls for the same key share
 * one in-flight promise (bounded fan-in for Auth/Token/Quota refreshes). The
 * entry is cleared on both success and failure so later callers re-run.
 */
export declare class SingleFlightMap<T = unknown> {
    private readonly inflight;
    run(key: string, fn: () => Promise<T>): Promise<T>;
    has(key: string): boolean;
    get size(): number;
}
export declare const sharedAdaptiveRateLimiter: AdaptiveRateLimiter;
//# sourceMappingURL=rateLimit.d.ts.map