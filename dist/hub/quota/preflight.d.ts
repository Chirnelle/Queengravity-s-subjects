/**
 * Quota preflight gate (track D / phase 1).
 * Combines a provider quota snapshot (balance / remaining credits / daily
 * left-over) with the live AdaptiveRateLimiter state to decide, before a request
 * is spent, whether to proceed, down-weight (warn), or switch away (skip).
 * Also reports a small reset-urgency bonus so routers prefer eating free or
 * rolling quota that is about to expire.
 */
import type { ProviderQuotaSnapshot } from '../types';
import { type AdaptiveRateLimiter } from './rateLimit';
export type QuotaPreflightDecision = 'proceed' | 'warn' | 'skip';
export interface QuotaPreflightInput {
    /** Provider quota snapshot (balance, remainingToday, 5h window, ...). */
    snapshot: ProviderQuotaSnapshot;
    /** Optional live adaptive limiter folded into the decision as a fallback. */
    limiter?: AdaptiveRateLimiter;
    /** Limiter key (`providerId:accountKey`); defaults to `snapshot.providerId`. */
    key?: string;
    /** Injectable clock (defaults to `Date.now`). */
    now?: number;
    /** Mark the quota as free / rolling-reset budget (enables the urgency bonus). */
    freeOrRollingReset?: boolean;
    /** Explicit reset time (ms epoch) when known outside the snapshot. */
    resetAt?: number;
    /** Warn threshold on usage fraction (0-1). Default 0.8. */
    warnThreshold?: number;
    /** Skip threshold on usage fraction (0-1). Default 0.95. */
    skipThreshold?: number;
    /** Max positive reset-urgency bonus. Default 5. */
    maxResetBonus?: number;
}
export interface QuotaPreflightResult {
    decision: QuotaPreflightDecision;
    reason: string;
    /** Remaining fraction (0-1) when derivable. */
    remainingFraction?: number;
    /** Used fraction (0-1) when derivable. */
    usedFraction?: number;
    /** Reset time in ms epoch when known/derivable. */
    resetAt?: number;
    timeUntilResetMs?: number;
    /** Small positive score (0 when not applicable) for expiring free/rolling quota. */
    resetUrgencyBonus: number;
}
/**
 * Decide how a candidate provider should be treated before spending a request.
 * `proceed` keeps it; `warn` down-weights it (>= 80% used or very low quota);
 * `skip` switches away early (>= 95% used, exhausted, or in cooldown).
 */
export declare function evaluateQuotaPreflight(input: QuotaPreflightInput): QuotaPreflightResult;
//# sourceMappingURL=preflight.d.ts.map