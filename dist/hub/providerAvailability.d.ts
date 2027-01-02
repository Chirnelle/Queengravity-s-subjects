/**
 * Unified Provider Availability Ledger & Failure Diagnostics.
 *
 * Tracks temporary provider unavailability (not logged in, membership required,
 * no credits, periodic quota exhausted, rate limited, transient failure)
 * separately from manual `disabledProviders`, so faulty providers are hidden
 * from Agent selection immediately yet always auto-recover when the condition
 * clears or expires.
 */
import type { HubState, ProviderAvailabilityRecord, ProviderUnavailableReason, TaskSnapshot } from './types';
export type { ProviderAvailabilityRecord, ProviderUnavailableReason };
/** Escalating cooldowns for transient failures: 5m -> 15m -> 30m -> 60m. */
export declare const TRANSIENT_BACKOFF_SEC: readonly [number, number, number, number];
/** Short retry grace (15s) for providers that recently succeeded in another/current session. */
export declare const RECENTLY_HEALTHY_RETRY_SEC = 15;
export declare const RECENTLY_HEALTHY_WINDOW_MS: number;
export declare const RECENTLY_HEALTHY_GRACE_ATTEMPTS = 2;
export declare const DEFAULT_RATE_LIMIT_SEC: number;
export declare const DEFAULT_DAILY_QUOTA_SEC: number;
export declare const DEFAULT_WEEKLY_QUOTA_SEC: number;
export declare const PASSIVE_PROBE_INTERVAL_SEC: number;
/** Long cooldown (6h) for models that were delisted or are no longer offered for free. */
export declare const MODEL_UNAVAILABLE_COOLDOWN_SEC: number;
export interface ClassifiedProviderFailure {
    reason: ProviderUnavailableReason;
    recoverAfterSec: number | null;
    detail: string;
    actionHint: string;
    errorCode?: string;
    /**
     * `false` means the failure is model-scoped only (e.g. WorkBuddy per-model
     * free limit) and MUST NOT mark the whole provider unavailable.
     */
    unavailable?: boolean;
    scope?: 'provider' | 'model';
}
export interface PreflightAvailabilityResult {
    unavailable: boolean;
    reason?: ProviderUnavailableReason;
    detail?: string;
    actionHint?: string;
    recoverAt?: string | null;
}
/**
 * True when the failure is a per-model free-tier limit on a WorkBuddy-style
 * credits provider, so other models (e.g. DeepSeek) remain usable.
 */
export declare function isPerModelSwitchableLimit(providerId: string, hay: string, kind?: string): boolean;
export declare function isBusyOccupancyError(error: unknown, fallbackKind?: string): boolean;
export declare function isExclusiveProvider(providerId: string, driver?: string): boolean;
export declare function isProviderBusyInTasks(providerId: string, tasks: TaskSnapshot[] | undefined): boolean;
export declare function wasProviderRecentlyHealthy(providerId: string, tasks: TaskSnapshot[] | undefined, nowMs?: number, windowMs?: number): boolean;
export declare function reasonLabelZh(reason: ProviderUnavailableReason): string;
export declare function defaultActionHint(reason: ProviderUnavailableReason): string;
export declare function classifyProviderFailure(error: unknown, opts?: {
    providerId?: string;
    fallbackKind?: string;
    priorFailureCount?: number;
    retryAfterSec?: number;
    recentlyHealthy?: boolean;
}): ClassifiedProviderFailure;
export declare function normalizeProviderKey(providerId: string): string;
export declare function getEffectiveProviderAvailability(providerId: string, map: Record<string, ProviderAvailabilityRecord> | undefined, nowMs?: number): ProviderAvailabilityRecord | null;
export declare function isProviderUnavailable(providerId: string, map: Record<string, ProviderAvailabilityRecord> | undefined, nowMs?: number): boolean;
export declare function listUnavailableProviders(map: Record<string, ProviderAvailabilityRecord> | undefined, nowMs?: number, opts?: {
    onlyUnacknowledged?: boolean;
}): ProviderAvailabilityRecord[];
export declare function markProviderUnavailable(map: Record<string, ProviderAvailabilityRecord>, input: {
    providerId: string;
    reason: ProviderUnavailableReason;
    detail?: string;
    actionHint?: string;
    recoverAfterSec?: number | null;
    recoverAt?: string | null;
    errorCode?: string;
    taskId?: string;
}, nowMs?: number): ProviderAvailabilityRecord;
export declare function markProviderAvailable(map: Record<string, ProviderAvailabilityRecord> | undefined, providerId: string): boolean;
export declare function acknowledgeProviderAlerts(map: Record<string, ProviderAvailabilityRecord> | undefined, providerIds?: string[], nowMs?: number): number;
/**
 * Preflight check using already-known local auth & credit state (zero network calls).
 */
export declare function evaluateProviderPreflight(providerId: string, state: Partial<HubState> | null | undefined, nowMs?: number): PreflightAvailabilityResult;
export declare function formatRemainingZh(recoverAt: string | null | undefined, nowMs?: number): string;
export interface FailureDiagnosticsReport {
    ok: true;
    generatedAt: string;
    unavailableCount: number;
    unacknowledgedCount: number;
    unavailableProviders: Array<{
        providerId: string;
        reason: ProviderUnavailableReason;
        reasonZh: string;
        detail: string;
        actionHint: string;
        since: string;
        recoverAt: string | null;
        remainingSec: number | null;
        remainingText: string;
        failureCount: number;
        acknowledged: boolean;
        autoRecoveryMode: 'timer' | 'event_and_passive_probe';
    }>;
    recentFailures: Array<{
        taskId: string;
        provider: string;
        model?: string;
        status: string;
        endedAt?: string;
        reason: ProviderUnavailableReason;
        reasonZh: string;
        detail: string;
        actionHint: string;
    }>;
}
export declare function buildFailureDiagnosticsReport(state: Partial<HubState> | null | undefined, tasks: TaskSnapshot[], opts?: {
    provider?: string;
    taskId?: string;
    limit?: number;
    nowMs?: number;
}): FailureDiagnosticsReport;
//# sourceMappingURL=providerAvailability.d.ts.map