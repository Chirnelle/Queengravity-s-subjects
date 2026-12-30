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
export interface PromptCacheRecordInput {
    providerId: string;
    modelId?: string;
    /** Prompt size reported for the request (cached tokens are treated as part of it). */
    inputTokens: number;
    /** Prompt tokens served from the provider-side cache. */
    cachedTokens: number;
    /** Tokens billed at the cache-write premium, when the provider reports it. */
    cacheCreationTokens?: number;
    /** Input price in USD per 1M tokens; remembered per provider/model when given. */
    pricePer1mIn?: number;
}
export interface PromptCacheProviderMetrics {
    providerId: string;
    requests: number;
    inputTokens: number;
    cachedTokens: number;
    cacheCreationTokens: number;
    tokensSaved: number;
    hitRate: number;
    estimatedUsdSaved: number;
}
export interface PromptCacheTotals {
    requests: number;
    inputTokens: number;
    cachedTokens: number;
    cacheCreationTokens: number;
    tokensSaved: number;
    hitRate: number;
    estimatedUsdSaved: number;
}
export interface PromptCacheSnapshot {
    /** Sorted by providerId so snapshots stay stable across reads. */
    providers: PromptCacheProviderMetrics[];
    totals: PromptCacheTotals;
}
/** Conservative placeholder price used until a caller reports the real one. */
export declare const DEFAULT_PRICE_PER_1M_IN = 1;
export declare class PromptCacheSavingsTracker {
    private readonly providers;
    private readonly prices;
    private resolvePrice;
    /** Fold one request's cache usage into the ledger and return its provider row. */
    record(input: PromptCacheRecordInput): PromptCacheProviderMetrics;
    /** Metrics for one provider; an unknown provider reports zeroed counters. */
    getProviderMetrics(providerId: string): PromptCacheProviderMetrics;
    /** Desensitized snapshot: per-provider rows (sorted) plus global totals. */
    getSnapshot(): PromptCacheSnapshot;
    /** Drop every counter and remembered price (tests, provider removal). */
    reset(): void;
}
/** Process-wide ledger shared by the drivers and the HUD/telemetry routes. */
export declare const sharedPromptCacheTracker: PromptCacheSavingsTracker;
//# sourceMappingURL=cacheMetrics.d.ts.map