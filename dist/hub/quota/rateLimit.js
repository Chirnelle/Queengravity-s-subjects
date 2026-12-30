"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.sharedAdaptiveRateLimiter = exports.SingleFlightMap = exports.AdaptiveRateLimiter = exports.RateLimitTracker = void 0;
exports.parseResetAt = parseResetAt;
exports.parseRateLimitHeaders = parseRateLimitHeaders;
exports.nextUtcMidnight = nextUtcMidnight;
exports.computeRateLimitCooldown = computeRateLimitCooldown;
exports.rateLimitSnapshot = rateLimitSnapshot;
const requestOptions_1 = require("../../proxy/requestOptions");
function headerValue(headers, name) {
    const raw = headers[name] ?? headers[name.toLowerCase()];
    return Array.isArray(raw) ? raw[0] : raw;
}
function toNumber(value) {
    if (!value)
        return undefined;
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
function parseResetAt(raw, now = Date.now()) {
    const value = toNumber(raw);
    if (value !== undefined) {
        if (value >= MS_TIMESTAMP_THRESHOLD)
            return value; // epoch milliseconds
        if (value >= SECONDS_TIMESTAMP_THRESHOLD)
            return value * 1000; // epoch seconds
        return now + value * 1000; // relative seconds
    }
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : undefined;
}
/** Parse common rate-limit headers (OpenAI/Anthropic/OpenRouter variants). */
function parseRateLimitHeaders(headers, now = Date.now()) {
    const limit = toNumber(headerValue(headers, 'x-ratelimit-limit-requests') ??
        headerValue(headers, 'x-ratelimit-limit') ??
        headerValue(headers, 'anthropic-ratelimit-requests-limit') ??
        headerValue(headers, 'anthropic-ratelimit-tokens-limit') ??
        headerValue(headers, 'x-ratelimit-limit-tokens'));
    const remaining = toNumber(headerValue(headers, 'x-ratelimit-remaining-requests') ??
        headerValue(headers, 'x-ratelimit-remaining') ??
        headerValue(headers, 'anthropic-ratelimit-requests-remaining') ??
        headerValue(headers, 'anthropic-ratelimit-tokens-remaining') ??
        headerValue(headers, 'x-ratelimit-remaining-tokens'));
    const resetRaw = headerValue(headers, 'x-ratelimit-reset-requests') ??
        headerValue(headers, 'x-ratelimit-reset') ??
        headerValue(headers, 'anthropic-ratelimit-requests-reset') ??
        headerValue(headers, 'anthropic-ratelimit-tokens-reset') ??
        headerValue(headers, 'x-ratelimit-reset-tokens');
    const resetAt = resetRaw ? parseResetAt(resetRaw, now) : undefined;
    const retryAfterMs = (0, requestOptions_1.parseRetryAfter)(headerValue(headers, 'retry-after'), now);
    const retryAfterSec = retryAfterMs > 0 ? Math.ceil(retryAfterMs / 1000) : undefined;
    return {
        ...(limit !== undefined ? { limit } : {}),
        ...(remaining !== undefined ? { remaining } : {}),
        ...(resetAt !== undefined ? { resetAt } : {}),
        ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
    };
}
/** Next UTC midnight in ms. */
function nextUtcMidnight(now = Date.now()) {
    const date = new Date(now);
    return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1);
}
function utcDay(now = Date.now()) {
    return new Date(now).toISOString().slice(0, 10);
}
class RateLimitTracker {
    constructor(now = Date.now) {
        this.now = now;
        this.counts = new Map();
    }
    record(providerId) {
        const day = utcDay(this.now());
        const entry = this.counts.get(providerId);
        if (!entry || entry.day !== day) {
            this.counts.set(providerId, { day, count: 1 });
            return 1;
        }
        entry.count += 1;
        return entry.count;
    }
    countToday(providerId) {
        const entry = this.counts.get(providerId);
        return entry && entry.day === utcDay(this.now()) ? entry.count : 0;
    }
}
exports.RateLimitTracker = RateLimitTracker;
/**
 * Compute the cooldown for a 429. Daily exhaustion (remaining === 0) waits until
 * the next UTC midnight; otherwise retry-after, else 60s.
 */
function computeRateLimitCooldown(headers, now = Date.now()) {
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
function rateLimitSnapshot(provider, headers, requestsToday) {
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
/**
 * Zero-dependency adaptive rate limiter keyed by `providerId:accountKey`.
 * Learns remaining/reset/spacing from response headers, then paces and queues
 * callers (FIFO) instead of letting them collide into a 429. Callers can bail
 * out early (and switch providers) when the known wait exceeds their budget.
 */
class AdaptiveRateLimiter {
    constructor(options = {}) {
        this.states = new Map();
        this.maxConcurrency = Math.max(1, options.maxConcurrencyPerKey ?? 4);
        this.defaultMaxWaitMs = Math.max(0, options.defaultMaxWaitMs ?? 30000);
        this.maxSpacingMs = Math.max(0, options.maxSpacingMs ?? 60000);
        this.now = options.now ?? Date.now;
    }
    state(key) {
        let state = this.states.get(key);
        if (!state) {
            state = { minSpacingMs: 0, limitedUntil: 0, nextAllowedAt: 0, inFlight: 0, queue: [], timer: null };
            this.states.set(key, state);
        }
        return state;
    }
    refreshWindow(state, now) {
        if (state.resetAt !== undefined && now >= state.resetAt) {
            state.remaining = state.limit;
            state.resetAt = undefined;
            state.minSpacingMs = 0;
        }
    }
    gateAt(state) {
        const exhausted = state.remaining === 0 && state.resetAt !== undefined ? state.resetAt : 0;
        return Math.max(state.limitedUntil, state.nextAllowedAt, exhausted);
    }
    /** Learn remaining/reset/spacing from a provider response's headers. */
    observeHeaders(key, headers, now = this.now()) {
        const parsed = parseRateLimitHeaders(headers, now);
        const state = this.state(key);
        this.refreshWindow(state, now);
        if (parsed.limit !== undefined)
            state.limit = parsed.limit;
        if (parsed.remaining !== undefined)
            state.remaining = parsed.remaining;
        if (parsed.resetAt !== undefined)
            state.resetAt = parsed.resetAt;
        if (parsed.remaining !== undefined && parsed.remaining > 0 && state.resetAt !== undefined && state.resetAt > now) {
            // Spread the remaining calls evenly until the window resets (uniform pacing).
            const spacing = (state.resetAt - now) / parsed.remaining;
            state.minSpacingMs = Math.min(this.maxSpacingMs, Math.max(0, spacing));
        }
        else if (parsed.remaining === 0) {
            state.minSpacingMs = 0;
        }
        if (parsed.retryAfterSec !== undefined) {
            state.limitedUntil = Math.max(state.limitedUntil, now + parsed.retryAfterSec * 1000);
        }
        this.pump(key, state);
        return parsed;
    }
    /** Apply a 429: hold the key for `retryAfterMs` and wake any queued waiters. */
    markRateLimited(key, retryAfterMs, now = this.now()) {
        const state = this.state(key);
        const wait = Math.max(0, retryAfterMs);
        state.limitedUntil = Math.max(state.limitedUntil, now + wait);
        if (state.remaining !== undefined)
            state.remaining = 0;
        this.pump(key, state);
    }
    /**
     * Acquire a concurrency slot for `key`. On a short rate-limit/pacing gate or
     * the per-key concurrency cap, wait in FIFO order bounded by `maxWaitMs` and an
     * optional `AbortSignal`. When the known wait already exceeds `maxWaitMs`,
     * resolve immediately with `{ acquired: false, retryAfterMs }` so the caller can
     * switch providers.
     */
    acquireSlot(key, options = {}) {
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
        return new Promise((resolve) => {
            const waiter = { resolve, enqueuedAt: now, deadline: now + maxWaitMs, settled: false };
            if (options.signal) {
                waiter.signal = options.signal;
                waiter.onAbort = () => {
                    if (waiter.settled)
                        return;
                    const index = state.queue.indexOf(waiter);
                    if (index >= 0)
                        state.queue.splice(index, 1);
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
    getState(key) {
        const state = this.states.get(key);
        if (!state)
            return undefined;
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
    settle(waiter, result) {
        if (waiter.settled)
            return;
        waiter.settled = true;
        if (waiter.signal && waiter.onAbort)
            waiter.signal.removeEventListener('abort', waiter.onAbort);
        waiter.resolve(result);
    }
    schedule(key, state, delayMs) {
        if (state.timer)
            return;
        const delay = Math.max(1, Math.ceil(delayMs));
        state.timer = setTimeout(() => {
            state.timer = null;
            this.pump(key, state);
        }, delay);
        state.timer.unref?.();
    }
    admit(state, now) {
        state.inFlight += 1;
        state.nextAllowedAt = now + state.minSpacingMs;
        if (state.remaining !== undefined && state.remaining > 0)
            state.remaining -= 1;
    }
    release(key) {
        const state = this.states.get(key);
        if (!state)
            return;
        if (state.inFlight > 0)
            state.inFlight -= 1;
        this.pump(key, state);
    }
    pump(key, state) {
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
exports.AdaptiveRateLimiter = AdaptiveRateLimiter;
/**
 * Lightweight single-flight map: concurrent `run` calls for the same key share
 * one in-flight promise (bounded fan-in for Auth/Token/Quota refreshes). The
 * entry is cleared on both success and failure so later callers re-run.
 */
class SingleFlightMap {
    constructor() {
        this.inflight = new Map();
    }
    run(key, fn) {
        const existing = this.inflight.get(key);
        if (existing)
            return existing;
        const promise = (async () => {
            try {
                return await fn();
            }
            finally {
                this.inflight.delete(key);
            }
        })();
        this.inflight.set(key, promise);
        return promise;
    }
    has(key) {
        return this.inflight.has(key);
    }
    get size() {
        return this.inflight.size;
    }
}
exports.SingleFlightMap = SingleFlightMap;
exports.sharedAdaptiveRateLimiter = new AdaptiveRateLimiter();
//# sourceMappingURL=rateLimit.js.map