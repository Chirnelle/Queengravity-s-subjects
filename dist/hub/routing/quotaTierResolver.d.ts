/**
 * Quota tier resolver (pure).
 * Classifies a provider/model candidate into a routing quota tier with a base
 * score, and resolves/pruens active temporary priority boosts.
 *
 * Pure TypeScript; no I/O, no Electron.
 */
import type { ProviderConfig, ProviderModelSpec, ProviderQuotaSnapshot, QuotaTier, TemporaryPriorityBoost } from '../types';
export declare const QUOTA_TIER_BASE_SCORES: Record<QuotaTier, number>;
export declare const QUOTA_TIER_LABELS: Record<QuotaTier, string>;
export declare const TEMP_BOOST_LEVEL_VALUES: {
    readonly high: 45;
    readonly max: 75;
};
export declare const MAX_TEMP_BOOST = 80;
export declare const DEFAULT_TEMP_BOOST_TTL_MS: number;
/** True when the snapshot exposes any finite numeric rolling 5h window field. */
export declare function hasRollingQuotaWindow(quota?: ProviderQuotaSnapshot): boolean;
export interface ActiveDailyAllowanceInput {
    provider: Pick<ProviderConfig, 'id' | 'driver' | 'billing' | 'category' | 'quota_driver'>;
    model?: ProviderModelSpec;
    quota?: ProviderQuotaSnapshot;
    isWorkbuddyFreeModel?: boolean;
    workbuddyFreeQuotaExhausted?: boolean;
}
/**
 * True when the candidate has a daily-resetting allowance (free or paid).
 * Deliberately ignores 5h rolling windows (`window5h*`, `fiveHourWindow`,
 * `rolling5hWindow`): those are `paid_rolling`, never `daily_allowance`.
 */
export declare function hasActiveDailyAllowance(input: ActiveDailyAllowanceInput): boolean;
/**
 * True when a CLI/IDE provider's credits are gifted (free) rather than paid.
 * WorkBuddy / Qoder / Trae CLI credits default to gifted unless the user
 * explicitly declared a paid origin or paid billing tag.
 */
export declare function isCliGiftedCreditsProvider(provider: Pick<ProviderConfig, 'id' | 'driver' | 'billing' | 'category'>): boolean;
export interface ResolvedQuotaTier {
    quotaTier: QuotaTier;
    label: string;
    baseScore: number;
    expiringBonus: number;
    dailyUrgencyBonus: number;
    rollingUrgencyBonus: number;
}
export interface ResolveQuotaTierInput {
    provider: ProviderConfig;
    model?: ProviderModelSpec;
    quota?: ProviderQuotaSnapshot;
    isWorkbuddyFreeModel?: boolean;
    workbuddyFreeQuotaExhausted?: boolean;
    workbuddyHasExpiringCredits?: boolean;
    resetUrgencyBonus?: number;
}
/**
 * Resolve the routing quota tier for a provider/model candidate.
 * Priority: daily allowance > free credits > paid rolling > fixed PAYG.
 */
export declare function resolveQuotaTier(input: ResolveQuotaTierInput): ResolvedQuotaTier;
/**
 * Resolve the highest active temporary boost for a provider at `now`.
 * Provider ids match case-insensitively (with `:model` suffixes stripped and
 * legacy WorkBuddy aliases canonicalized).
 */
export declare function resolveActiveTemporaryBoost(boosts: TemporaryPriorityBoost[] | undefined, providerId: string, now: number): {
    boost: number;
    reason?: string;
};
/** Keep only active temporary boosts (`expiresAt` unset or in the future). */
export declare function pruneExpiredTemporaryBoosts(boosts: TemporaryPriorityBoost[] | undefined, now: number): TemporaryPriorityBoost[];
//# sourceMappingURL=quotaTierResolver.d.ts.map