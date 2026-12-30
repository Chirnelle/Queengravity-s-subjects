"use strict";
/**
 * Prompt-cache savings ledger (Track C / Phase 2B).
 *
 * Turns provider-reported cache usage ('cached_tokens',
 * 'cache_read_input_tokens', …) into a per-provider and global scoreboard:
 * hit rate, tokens served from cache and the USD those tokens would have cost
 * at the full input price.
 *
 * The tracker is pure in-memory (no I/O, no timers) and its snapshot is
 * desensitized: only aggregate counters per provider are exposed — never
 * prompt text, model ids, credentials or per-request detail.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.sharedPromptCacheTracker = exports.PromptCacheSavingsTracker = exports.DEFAULT_PRICE_PER_1M_IN = void 0;
/** Conservative placeholder price used until a caller reports the real one. */
exports.DEFAULT_PRICE_PER_1M_IN = 1;
const HIT_RATE_DECIMALS = 4;
const USD_DECIMALS = 6;
const USD_PER_TOKEN = 1 / 1000000;
function positiveCount(value) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)
        return 0;
    return Math.floor(value);
}
function round(value, decimals) {
    const factor = 10 ** decimals;
    return Math.round(value * factor) / factor;
}
/** Cached share of the prompt; clamped so noisy provider reports cannot exceed 1. */
function hitRateOf(cachedTokens, inputTokens) {
    const denominator = Math.max(inputTokens, cachedTokens);
    return denominator > 0 ? round(cachedTokens / denominator, HIT_RATE_DECIMALS) : 0;
}
function emptyMetrics(providerId) {
    return {
        providerId,
        requests: 0,
        inputTokens: 0,
        cachedTokens: 0,
        cacheCreationTokens: 0,
        tokensSaved: 0,
        hitRate: 0,
        estimatedUsdSaved: 0,
    };
}
class PromptCacheSavingsTracker {
    constructor() {
        this.providers = new Map();
        this.prices = new Map();
    }
    resolvePrice(providerId, modelId, reported) {
        const key = providerId + '\u0000' + modelId;
        if (typeof reported === 'number' && Number.isFinite(reported) && reported > 0) {
            this.prices.set(key, reported);
            return reported;
        }
        return this.prices.get(key) ?? exports.DEFAULT_PRICE_PER_1M_IN;
    }
    /** Fold one request's cache usage into the ledger and return its provider row. */
    record(input) {
        const providerId = typeof input?.providerId === 'string' && input.providerId.trim() ? input.providerId.trim() : 'unknown';
        const modelId = typeof input?.modelId === 'string' ? input.modelId.trim() : '';
        const inputTokens = positiveCount(input?.inputTokens);
        const cachedTokens = positiveCount(input?.cachedTokens);
        const cacheCreationTokens = positiveCount(input?.cacheCreationTokens);
        const pricePer1mIn = this.resolvePrice(providerId, modelId, input?.pricePer1mIn);
        const next = { ...(this.providers.get(providerId) ?? emptyMetrics(providerId)) };
        next.requests += 1;
        next.inputTokens += inputTokens;
        next.cachedTokens += cachedTokens;
        next.cacheCreationTokens += cacheCreationTokens;
        next.tokensSaved += cachedTokens;
        next.hitRate = hitRateOf(next.cachedTokens, next.inputTokens);
        next.estimatedUsdSaved = round(next.estimatedUsdSaved + cachedTokens * USD_PER_TOKEN * pricePer1mIn, USD_DECIMALS);
        this.providers.set(providerId, next);
        return { ...next };
    }
    /** Metrics for one provider; an unknown provider reports zeroed counters. */
    getProviderMetrics(providerId) {
        const key = typeof providerId === 'string' ? providerId.trim() : '';
        const found = this.providers.get(key);
        return found ? { ...found } : emptyMetrics(key || 'unknown');
    }
    /** Desensitized snapshot: per-provider rows (sorted) plus global totals. */
    getSnapshot() {
        const providers = Array.from(this.providers.values())
            .map((entry) => ({ ...entry }))
            .sort((left, right) => left.providerId.localeCompare(right.providerId));
        const totals = {
            requests: 0,
            inputTokens: 0,
            cachedTokens: 0,
            cacheCreationTokens: 0,
            tokensSaved: 0,
            hitRate: 0,
            estimatedUsdSaved: 0,
        };
        for (const entry of providers) {
            totals.requests += entry.requests;
            totals.inputTokens += entry.inputTokens;
            totals.cachedTokens += entry.cachedTokens;
            totals.cacheCreationTokens += entry.cacheCreationTokens;
            totals.tokensSaved += entry.tokensSaved;
            totals.estimatedUsdSaved = round(totals.estimatedUsdSaved + entry.estimatedUsdSaved, USD_DECIMALS);
        }
        totals.hitRate = hitRateOf(totals.cachedTokens, totals.inputTokens);
        return { providers, totals };
    }
    /** Drop every counter and remembered price (tests, provider removal). */
    reset() {
        this.providers.clear();
        this.prices.clear();
    }
}
exports.PromptCacheSavingsTracker = PromptCacheSavingsTracker;
/** Process-wide ledger shared by the drivers and the HUD/telemetry routes. */
exports.sharedPromptCacheTracker = new PromptCacheSavingsTracker();
//# sourceMappingURL=cacheMetrics.js.map