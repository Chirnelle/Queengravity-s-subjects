/**
 * User-declared real billing resolver.
 *
 * Precedence (strict):
 *   1. `model.user_billing_tag` (per-model user override)
 *   2. `provider.billing.userBillingTag` (per-provider user declaration)
 *   3. `'unknown'` fallback (local category -> real free; else conservative pricing heuristic)
 */
import type { ProviderConfig, ProviderModelSpec } from '../types';
import type { ResolvedBillingInfo, RouterTaskType, UserBillingTag } from './types';
export declare const DEFAULT_RUN_COST_REF_USD = 0.01;
export declare function isValidUserBillingTag(value: unknown): value is UserBillingTag;
export declare function resolveEffectiveBillingTag(provider: ProviderConfig, model?: ProviderModelSpec): UserBillingTag;
/**
 * Catalog price resolution with legacy alias support.
 * Canonical fields are `price_per_1m_in` / `price_per_1m_out`; legacy catalog
 * snapshots may only expose `input_cost_per_1m` / `output_cost_per_1m`.
 */
export declare function resolveCatalogPrices(model?: ProviderModelSpec): {
    inPrice?: number;
    outPrice?: number;
};
export declare function isProviderModelRealFree(provider: ProviderConfig, model?: ProviderModelSpec): boolean;
export declare function billingBadgeLabel(tag: UserBillingTag): string;
export interface ResolveBillingUtilityInput {
    provider: ProviderConfig;
    model?: ProviderModelSpec;
    taskType?: RouterTaskType;
    estInputTokens?: number;
    expansionRatio?: number;
    cacheHitRate?: number;
    quotaBurnPressure?: number;
}
export declare function resolveEffectiveBilling(input: ResolveBillingUtilityInput): ResolvedBillingInfo;
//# sourceMappingURL=billingResolver.d.ts.map