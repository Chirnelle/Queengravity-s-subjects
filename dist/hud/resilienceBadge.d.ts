export type ResilienceBadgeTone = 'ok' | 'warn' | 'critical';
export type ResilienceCircuitStateName = 'CLOSED' | 'OPEN' | 'HALF_OPEN';
export type ResilienceAlertSeverityName = 'critical' | 'warn' | 'info';
/** Structural mirror of `NodeCircuitSnapshotEntry` (src/hub/state/circuitBreaker.ts). */
export interface ResilienceCircuitEntryLike {
    key?: string;
    state?: ResilienceCircuitStateName | string;
    consecutiveFailures?: number;
    /** Milliseconds until the next probe is allowed (0 when CLOSED or eligible). */
    retryAfterMs?: number;
    probing?: boolean;
}
/** Structural mirror of `NodeCircuitBreakerSnapshot`. */
export interface ResilienceCircuitSnapshotLike {
    tracked?: number;
    closed?: number;
    open?: number;
    halfOpen?: number;
    incidentMode?: boolean;
    entries?: ReadonlyArray<ResilienceCircuitEntryLike | null> | null;
}
/** Structural mirror of `PromptCacheTotals` (src/hub/quota/cacheMetrics.ts). */
export interface ResilienceCacheTotalsLike {
    requests?: number;
    inputTokens?: number;
    cachedTokens?: number;
    cacheCreationTokens?: number;
    tokensSaved?: number;
    hitRate?: number;
    estimatedUsdSaved?: number;
}
/** Structural mirror of `PromptCacheSnapshot` (only the totals are needed by the badge). */
export interface ResiliencePromptCacheLike {
    providers?: ReadonlyArray<unknown> | null;
    totals?: ResilienceCacheTotalsLike | null;
}
/** Structural mirror of a readiness alert entry (src/hub/observability/readinessAlerts.ts). */
export interface ResilienceAlertLike {
    id?: string;
    severity?: ResilienceAlertSeverityName | string;
    category?: string;
    providerId?: string;
    title?: string;
    detail?: string;
    retryAfterMs?: number;
}
/** Structural mirror of `ProviderTelemetryStats` (src/hub/telemetry.ts). */
export interface ResilienceProviderStatsLike {
    p50LatencyMs?: number;
    p95LatencyMs?: number;
    recentSuccessRate?: number;
    cacheHitRate?: number;
}
export interface ResilienceBadgeInput {
    /** Desensitized `sharedNodeCircuitBreaker.getSnapshot()` payload. */
    circuitBreaker?: ResilienceCircuitSnapshotLike | null;
    /** Desensitized `sharedPromptCacheTracker.getSnapshot()` payload. */
    promptCache?: ResiliencePromptCacheLike | null;
    /** `evaluateReadinessAlerts()` output (already severity-sorted by the hub). */
    alerts?: ReadonlyArray<ResilienceAlertLike | null> | null;
    /** `telemetry.getSnapshot().providerStats` keyed by provider id. */
    providerStats?: Record<string, ResilienceProviderStatsLike | null> | null;
    /** Visible circuit chips cap (defaults to 3, clamped to 0..3). */
    maxCircuitItems?: number;
}
/** A single clickable circuit node — enough for the HUD to offer a one-click reset. */
export interface ResilienceBadgeCircuitItem {
    /** Full desensitized circuit key; safe to send straight back to the reset endpoint. */
    key: string;
    state: 'OPEN' | 'HALF_OPEN';
    tone: 'warn' | 'critical';
    /** Compact display label, e.g. `openai:gpt-4o · OPEN`. */
    label: string;
    /** `retry in 42s` / `probing` / `probe ready`. */
    hint: string;
    retryAfterMs: number;
}
export interface ResilienceBadgeMetrics {
    openCircuits: number;
    halfOpenCircuits: number;
    totalCircuits: number;
    criticalAlerts: number;
    warnAlerts: number;
    infoAlerts: number;
    /** Prompt-cache hit rate in [0,1] (0 when no cache data). */
    cacheHitRate: number;
    cacheUsdSaved: number;
    /** Worst provider p95 latency in ms (0 when unknown). */
    p95LatencyMs: number;
    /** Worst provider success rate in [0,1], null when no sample exists. */
    successRate: number | null;
}
export interface ResilienceBadgeViewModel {
    tone: ResilienceBadgeTone;
    /** True when there is nothing worth showing — the renderer emits a hidden placeholder. */
    isEmpty: boolean;
    label: string;
    summary: string;
    summaryParts: string[];
    /** At most `MAX_RESILIENCE_BADGE_CIRCUITS` entries, OPEN first. */
    circuits: ResilienceBadgeCircuitItem[];
    metrics: ResilienceBadgeMetrics;
}
export declare const MAX_RESILIENCE_BADGE_CIRCUITS = 3;
/**
 * Build the compact resilience badge view model.
 *
 * Status precedence: `critical` (incident mode / critical alert) > `warn` (open or
 * half-open circuit, warn alert, p95 above 12s, success rate below 0.6) > `ok`.
 */
export declare function buildResilienceBadgeViewModel(input?: ResilienceBadgeInput): ResilienceBadgeViewModel;
/**
 * Render the badge as a minimal inline-HTML pill.
 *
 * Every OPEN/HALF_OPEN circuit gets `data-action="reset-circuit"` +
 * `data-circuit-key="..."` so the panel can bind a single delegated click handler
 * (the key is the exact value the reset endpoint expects). All dynamic text is
 * escaped with the shared HUD `esc()` helper.
 */
export declare function renderResilienceBadgeHtml(viewModel?: ResilienceBadgeViewModel | null): string;
//# sourceMappingURL=resilienceBadge.d.ts.map